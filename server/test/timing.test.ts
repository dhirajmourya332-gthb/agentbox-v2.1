import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A throwaway database: the tuning log and the learned durations read and write it.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-timing-")));
const dirs = Object.fromEntries(["data", "agents", "work", "skills", "team", "secrets", "integrations"].map((d) => {
  fs.mkdirSync(path.join(tmp, d), { recursive: true });
  return [d, path.join(tmp, d)];
}));
const configFile = path.join(tmp, "config.yaml");
fs.writeFileSync(configFile, `host: lima\naccess: ssh-tunnel\nuser: ${os.userInfo().username}\npaths: { data: ${dirs.data}, work: ${dirs.work}, agents: ${dirs.agents}, skills: ${dirs.skills}, team: ${dirs.team}, secrets: ${dirs.secrets}, integrations: ${dirs.integrations} }\nmodules: { display: false }\n`);
Object.assign(process.env, {
  AGENTBOX_CONFIG: configFile, AGENTBOX_DATA: dirs.data, AGENTBOX_AGENTS: dirs.agents, AGENTBOX_WORK: dirs.work, AGENTBOX_SKILLS: dirs.skills,
  AGENTBOX_TEAM: dirs.team, AGENTBOX_SECRETS: dirs.secrets, AGENTBOX_INTEGRATIONS: dirs.integrations, NO_COLOR: "1",
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { all, run } = await import("../src/db.ts");
run(`PRAGMA foreign_keys = OFF`);
const D = await import("../src/durations.ts");
const { defaultTimeoutMs, MAX_BASH_TIMEOUT_MS, clockLine, fmtDuration, createTiming, uncappedWait, DEFAULT_BASH_TIMEOUT_MS, normaliseCommand, repeatTracker, failureKey } = await import("../src/timing.ts");

const pre = (command: string, extra: Record<string, unknown> = {}, tool = "Bash") =>
  ({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command, ...extra } });

test("fmtDuration", () => {
  assert.equal(fmtDuration(12_000), "12s");
  assert.equal(fmtDuration(372_000), "6m 12s");
  assert.equal(fmtDuration(3_900_000), "1h 05m");
});

test("clockLine: time, task age, last activity; quiet bits left out when fresh", () => {
  const now = new Date("2026-12-07T14:32:00Z");
  assert.equal(clockLine(now, "2026-12-07T14:31:40Z"), "⏱ Now 2026-12-07 14:32 UTC");
  assert.equal(clockLine(now, "2026-12-07T13:32:00Z", "2026-12-07T14:20:00Z"), "⏱ Now 2026-12-07 14:32 UTC · task started 1h 00m ago · last activity 12m 00s ago");
});

test("uncappedWait refuses open-ended waits, allows capped ones", () => {
  for (const c of ["gh pr checks 12 --watch", "cd x && gh run watch 5", "tail -f /var/log/x", "tail -F x.log", "watch -n5 ls", "while true; do date; done", "sleep 600", "sleep 5m"]) {
    assert.ok(uncappedWait(c), c);
  }
  for (const c of ["timeout 120 gh pr checks 12 --watch", "gh pr checks 12", "sleep 5", "sleep 90", "tail -n 50 x.log", "git push", "rg watch src"]) {
    assert.equal(uncappedWait(c), null, c);
  }
});

test("timeoutGuard: default timeout, agent's own kept, background untouched, watch denied", async () => {
  const g = createTiming().guard;
  const r: any = await g(pre("npm test"));
  assert.equal(r.hookSpecificOutput.updatedInput.timeout, MAX_BASH_TIMEOUT_MS);
  assert.equal(r.hookSpecificOutput.updatedInput.command, "npm test");
  const q: any = await g(pre("curl -s https://example.com"));
  assert.equal(q.hookSpecificOutput.updatedInput.timeout, DEFAULT_BASH_TIMEOUT_MS);
  assert.equal(q.hookSpecificOutput.permissionDecision, undefined, "no allow: other guards decide");
  assert.deepEqual(await g(pre("npm test", { timeout: 480000 })), {});
  assert.deepEqual(await g(pre("npm run dev", { run_in_background: true })), {});
  const d: any = await g(pre("gh pr checks 3 --watch"));
  assert.equal(d.hookSpecificOutput.permissionDecision, "deny");
  assert.match(d.hookSpecificOutput.permissionDecisionReason, /schedule_wakeup/);
  assert.deepEqual(await g(pre("ls", {}, "Read")), {});
});

test("timeNotes: silent for quick calls, notes slow calls and long turns once per interval", async () => {
  let t = 1_000_000;
  const n = createTiming({ startedAt: t, clock: () => t }).notes;
  const post = (ms: number) => ({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, duration_ms: ms });
  assert.deepEqual(await n(post(5000)), {});
  const slow: any = await n(post(6 * 60_000));
  assert.match(slow.hookSpecificOutput.additionalContext, /Running tests took 6m 00s/);
  t += 21 * 60_000;
  const long: any = await n(post(1000));
  assert.match(long.hookSpecificOutput.additionalContext, /running 21m 00s/);
  t += 60_000;
  assert.deepEqual(await n(post(1000)), {});
});

test("AGENTBOX_TIMING=off disables everything", async () => {
  process.env.AGENTBOX_TIMING = "off";
  try {
    assert.deepEqual(await createTiming().guard(pre("gh pr checks 3 --watch")), {});
    assert.equal(clockLine(new Date(), null), "");
  } finally { delete process.env.AGENTBOX_TIMING; }
});

test("defaultTimeoutMs: 2 min (the SDK default) for quick or unknown, 10 min for slow categories", () => {
  assert.equal(DEFAULT_BASH_TIMEOUT_MS, 120_000);
  for (const c of ["curl -s https://x.io", "git fetch origin", "git push", "ls -la", "gh pr checks 3", "some-unknown-tool --flag", "cd /w/app && git status"]) {
    assert.equal(defaultTimeoutMs(c), 120_000, c);
  }
  for (const c of ["npm test", "cd /w/app && npx vitest run", "pytest -q", "npm ci", "pip install -r r.txt", "npm run build", "docker build .", "docker compose up -d", "terraform apply -auto-approve", "kubectl apply -f x.yaml", "npm run deploy"]) {
    assert.equal(defaultTimeoutMs(c), MAX_BASH_TIMEOUT_MS, c);
  }
});

// ---- phase 2 ----

const MIN = 60_000;
const T0 = Date.parse("2026-12-06T10:00:00Z");
/** Seed n finished steps of one command, each taking `ms`, into the steps table (and the durations cache). */
let seq = 0;
const fresh = () => { D._reset(); run(`DELETE FROM steps`); };
function seed(n: number, summary: string, ms: number, over: Partial<{ kind: string; name: string; status: string; finished: boolean }> = {}) {
  run(`INSERT OR IGNORE INTO tasks (id, agent_id, source, prompt, status, created_at) VALUES ('t-seed', 'a', 'chat', 'p', 'done', ?)`, new Date(T0).toISOString());
  for (let i = 0; i < n; i++) {
    const start = T0 + (++seq) * 1000;
    run(`INSERT INTO steps (id, task_id, seq, kind, name, summary, input, output, status, started_at, finished_at) VALUES (?, 't-seed', ?, ?, ?, ?, '{}', NULL, ?, ?, ?)`,
      `s${seq}`, seq, over.kind ?? "shell", over.name ?? "Shell", summary, over.status ?? "done", new Date(start).toISOString(), over.finished === false ? null : new Date(start + ms).toISOString());
  }
}

test("percentile maths: linear interpolation, edge cases", () => {
  assert.equal(D.percentile([10], 0.9), 10);
  assert.equal(D.percentile([10, 20], 0.5), 15);
  assert.equal(D.percentile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(D.percentile([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0.9), 90);
  assert.ok(Number.isNaN(D.percentile([], 0.5)));
  assert.deepEqual(D.statOf([5, 1, 3]), { n: 3, p50: 3, p90: 4.6 });
});

test("categories: shell by shellActivity without specifics; browser by action; tools by name", () => {
  assert.equal(D.shellCategory("cd /work/web-app-4950 && npm test"), "Running tests");
  assert.equal(D.shellCategory("gh pr checks 4984"), "Checking CI");
  assert.equal(D.shellCategory("curl -s https://api.example.com/x"), "Calling a web service");
  assert.equal(D.shellCategory("frobnicate --now"), "Other command");
  assert.equal(D.categoryOf("browser", "Browser", "navigate · https://x.io"), "browser:navigate");
  assert.equal(D.categoryOfCall("mcp__browser__browser_navigate", { url: "https://x.io" }), "browser:navigate");
  assert.equal(D.categoryOfCall("mcp__browser__browser_take_screenshot", {}), "browser:take screenshot");
  assert.equal(D.categoryOfCall("Read", {}), null);
  assert.equal(D.categoryOfCall("mcp__team__get_task", {}), null);
});

test("learned stats: below the minimum samples there are none; at the minimum, p50/p90; failed and unfinished steps are ignored", () => {
  fresh();
  seed(9, "npm test", 60_000);
  D.rebuild(T0 + 3600_000);
  assert.equal(D.statFor("shell:Running tests"), null, "9 samples: not enough");
  seed(1, "npm test", 60_000);
  seed(5, "npm test", 9 * MIN, { status: "error" }); // a timeout kill must not teach the timeout
  seed(5, "npm test", 9 * MIN, { finished: false }); // killed by a restart
  D.rebuild(T0 + 3600_000);
  assert.deepEqual(D.statFor("shell:Running tests"), { n: 10, p50: 60_000, p90: 60_000 });
  // steps older than the window are out
  D.rebuild(T0 + 31 * 86_400_000 + 3600_000);
  assert.equal(D.statFor("shell:Running tests"), null);
  // sub-flag
  D.rebuild(T0 + 3600_000);
  process.env.AGENTBOX_TIMING_LEARN = "off";
  try { assert.equal(D.statFor("shell:Running tests"), null); } finally { delete process.env.AGENTBOX_TIMING_LEARN; }
});

test("incremental: a finished step updates the cache once", () => {
  fresh();
  const step = (id: string, ms: number) => ({ id, kind: "shell", name: "Shell", summary: "git push", status: "done", started_at: new Date(T0).toISOString(), finished_at: new Date(T0 + ms).toISOString() });
  for (let i = 0; i < 10; i++) D.onStep(step(`i${i}`, 2000));
  D.onStep(step("i0", 2000)); // the same step again
  D.onStep({ ...step("run", 1), status: "running", finished_at: null });
  assert.equal(D.statFor("shell:Pushing to GitHub")?.n, 10);
});

test("Bash default timeout: learned p90 × 2 with a 2 min floor and a 10 min cap; fixed defaults without history", () => {
  fresh();
  assert.equal(defaultTimeoutMs("git push"), 2 * MIN, "no history: phase-1 default");
  assert.equal(defaultTimeoutMs("npm test"), 10 * MIN);
  seed(10, "git push", 90_000); D.rebuild(T0 + 3600_000);
  assert.equal(defaultTimeoutMs("git push"), 3 * MIN, "p90 90 s × 2");
  seed(10, "curl -s https://x.io", 10_000); D.rebuild(T0 + 3600_000);
  assert.equal(defaultTimeoutMs("curl -s https://x.io"), 2 * MIN, "quick: floor 2 min");
  seed(10, "npm ci", 10_000); D.rebuild(T0 + 3600_000);
  assert.equal(defaultTimeoutMs("npm ci"), 5 * MIN, "slow-by-nature: floor 5 min");
  seed(10, "npm test", 100_000); D.rebuild(T0 + 3600_000);
  assert.equal(defaultTimeoutMs("npm test"), 5 * MIN, "p90 100 s × 3 = 5 min");
  seed(10, "npm run build", 150_000); D.rebuild(T0 + 3600_000);
  assert.equal(defaultTimeoutMs("npm run build"), 7.5 * MIN, "p90 150 s × 3");
  seed(10, "docker build .", 8 * MIN); D.rebuild(T0 + 3600_000);
  assert.equal(defaultTimeoutMs("docker build ."), 10 * MIN, "cap");
  assert.equal(defaultTimeoutMs("cd x && git push -u origin HEAD"), 3 * MIN);
});

test("the ⏱ note uses learned values", async () => {
  fresh();
  seed(10, "npm test", 100_000); D.rebuild(T0 + 3600_000);
  const t = createTiming({ startedAt: 1, clock: () => 2 });
  const post = (ms: number, tool = "Bash", command = "npm test") => ({ hook_event_name: "PostToolUse", tool_name: tool, tool_input: { command }, duration_ms: ms });
  const slow: any = await t.notes(post(372_000));
  assert.match(slow.hookSpecificOutput.additionalContext, /Running tests took 6m 12s, usually ~1m 40s here/);
  // learned: 40 s is slow against a 100 s p90? no (needs > 3×p90); 6 min is
  assert.deepEqual(await t.notes(post(45_000)), {});
  // a category with a short p90 gets noticed well before 2 min
  seed(10, "git push", 3_000); D.rebuild(T0 + 3600_000);
  const quick: any = await t.notes(post(40_000, "Bash", "git push"));
  assert.match(quick.hookSpecificOutput.additionalContext, /Pushing to GitHub took 40s, usually ~3s here/);
  // no history for the category: the phase-1 wording
  const none: any = await t.notes(post(3 * MIN, "Bash", "curl https://x.io"));
  assert.match(none.hookSpecificOutput.additionalContext, /a slow call; expected under 2m 00s/);
});

test("typical times summary: nothing without history, two short lines with it", () => {
  fresh();
  assert.equal(D.typicalTimes(), "");
  seed(10, "npm test", 2 * MIN); seed(10, "npm run build", 4 * MIN);
  seed(10, "navigate · https://x.io", 5000, { kind: "browser", name: "Browser" });
  D.rebuild(T0 + 3600_000);
  assert.equal(D.typicalTimes(), "Typical times on this machine: tests ~2 min (slow 2 min), builds ~4 min (slow 4 min)\npage load ~5s (slow 5s)");
});

test("normaliseCommand and failureKey", () => {
  assert.equal(normaliseCommand("  npm   test 2>&1 | tail -20 "), "npm test");
  assert.equal(normaliseCommand("npm test"), normaliseCommand("npm  test  2>&1"));
  assert.notEqual(normaliseCommand("npm test"), normaliseCommand("npm run build"));
  assert.equal(failureKey("mcp__browser__browser_click", { element: "Save", ref: "e5" }), "mcp__browser__browser_click:e5");
  assert.equal(failureKey("Read", {}), null);
});

test("repeat detector: fires once at the third failure in the window, not for different commands, resets on success", async () => {
  let t = 1_000_000;
  const timing = createTiming({ startedAt: t, clock: () => t });
  const fail = (command: string, tool = "Bash", input: any = { command }) => ({ hook_event_name: "PostToolUseFailure", tool_name: tool, tool_input: input, error: "Exit code 1", duration_ms: 50 });
  assert.deepEqual(await timing.failures(fail("npm test")), {});
  t += 2 * MIN; assert.deepEqual(await timing.failures(fail("npm  test 2>&1")), {});
  t += 3 * MIN;
  const hit: any = await timing.failures(fail("npm test"));
  assert.equal(hit.hookSpecificOutput.additionalContext, "⚠ this has failed 3 times in 5 min; change approach or escalate (blocker protocol)");
  t += MIN; assert.deepEqual(await timing.failures(fail("npm test")), {}, "once per pattern");
  // different commands are different patterns
  for (const c of ["make a", "make b", "make c"]) assert.deepEqual(await timing.failures(fail(c)), {});
  // outside the window: no (a fresh tracker, so the long-turn note stays out of it)
  const slowT = createTiming({ startedAt: Number.MAX_SAFE_INTEGER, clock: () => t });
  for (let i = 0; i < 3; i++) { t += 16 * MIN; assert.deepEqual(await slowT.failures(fail("slow thing")), {}); }
  const timing2 = createTiming({ startedAt: Number.MAX_SAFE_INTEGER, clock: () => t });
  // a success in between resets
  const ok = { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "flaky" }, duration_ms: 5 };
  await timing2.failures(fail("flaky")); await timing2.failures(fail("flaky")); await timing2.notes(ok);
  assert.deepEqual(await timing2.failures(fail("flaky")), {});
  // browser: the same action and target
  const click = (ref: string) => fail("", "mcp__browser__browser_click", { ref });
  await timing2.failures(click("e1")); await timing2.failures(click("e1"));
  assert.match(((await timing2.failures(click("e1"))) as any).hookSpecificOutput.additionalContext, /failed 3 times/);
  assert.deepEqual(await timing2.failures(click("e2")), {});
});

test("repeat sub-flag off: no warnings", async () => {
  process.env.AGENTBOX_TIMING_REPEAT = "off";
  try {
    const timing = createTiming();
    const f = { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "x" }, error: "Exit code 1" };
    for (let i = 0; i < 4; i++) assert.deepEqual(await timing.failures(f), {});
  } finally { delete process.env.AGENTBOX_TIMING_REPEAT; }
});

test("tuning log: a refused wait and a fired injected timeout each leave an events row", async () => {
  fresh(); run(`DELETE FROM events`);
  const timing = createTiming({ agentId: "agent-1", taskId: "task-1" });
  await timing.guard(pre("gh pr checks 9 --watch", { }));
  const ok: any = await timing.guard({ ...pre("npm test"), tool_use_id: "tu1" });
  assert.equal(ok.hookSpecificOutput.updatedInput.timeout, MAX_BASH_TIMEOUT_MS);
  await timing.failures({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "tu1", tool_input: { command: "npm test", timeout: MAX_BASH_TIMEOUT_MS }, error: "Exit code 143\nCommand timed out after 600s", duration_ms: 600_000 });
  await timing.failures({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "tu2", tool_input: { command: "ls", timeout: 5000 }, error: "Exit code 143\nCommand timed out after 5s", duration_ms: 5000 });
  await timing.failures({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "tu3", tool_input: { command: "false" }, error: "Exit code 1", duration_ms: 5 });
  const rows = all<any>(`SELECT type, agent_id, task_id, payload FROM events ORDER BY id`);
  assert.deepEqual(rows.map((r) => r.type), ["timing.refused", "timing.timeout", "timing.timeout"]);
  assert.ok(rows.every((r) => r.agent_id === "agent-1" && r.task_id === "task-1"));
  const refused = JSON.parse(rows[0].payload), fired = JSON.parse(rows[1].payload), own = JSON.parse(rows[2].payload);
  assert.match(refused.command, /--watch/);
  assert.deepEqual([fired.injected, fired.timeout_ms, fired.category, fired.took_ms], [true, MAX_BASH_TIMEOUT_MS, "shell:Running tests", 600_000]);
  assert.equal(own.injected, false, "the agent's own timeout is logged too, marked as not injected");
});

test("AGENTBOX_TIMING=off: no learned values, no failure notes, no log rows", async () => {
  process.env.AGENTBOX_TIMING = "off";
  try {
    run(`DELETE FROM events`);
    const timing = createTiming();
    assert.deepEqual(await timing.guard(pre("tail -f x")), {});
    assert.deepEqual(await timing.failures({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "x" }, error: "timed out" }), {});
    assert.equal(all(`SELECT 1 FROM events`).length, 0);
    assert.equal(D.typicalTimes(), "");
  } finally { delete process.env.AGENTBOX_TIMING; }
});
