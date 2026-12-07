import test from "node:test";
import assert from "node:assert/strict";
import { defaultTimeoutMs, MAX_BASH_TIMEOUT_MS, clockLine, fmtDuration, createTiming, uncappedWait, DEFAULT_BASH_TIMEOUT_MS } from "../src/timing.ts";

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
