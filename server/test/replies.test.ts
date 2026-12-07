/**
 * Reply to a message: reply_to is stored and returned, the agent's input carries the quoted original
 * (DM, task room, group), and a reply to a message outside the thread / room is refused.
 * In-process against a throwaway database, with the SDK's query faked (no Claude is run).
 *
 *   node --disable-warning=ExperimentalWarning --import tsx --test test/replies.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTBOX_TIMING = "off"; // the ⏱ clock line is covered in timing.test.ts
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentbox-replies-")));
const dirs = Object.fromEntries(["data", "agents", "work", "skills", "team", "secrets", "integrations"].map((d) => {
  fs.mkdirSync(path.join(tmp, d), { recursive: true });
  return [d, path.join(tmp, d)];
}));
const configFile = path.join(tmp, "config.yaml");
fs.writeFileSync(configFile, `host: lima\naccess: ssh-tunnel\nuser: ${os.userInfo().username}\npaths: { data: ${dirs.data}, work: ${dirs.work}, agents: ${dirs.agents}, skills: ${dirs.skills}, team: ${dirs.team}, secrets: ${dirs.secrets}, integrations: ${dirs.integrations} }\nmodules: { display: false }\n`);
Object.assign(process.env, {
  AGENTBOX_CONFIG: configFile, AGENTBOX_DATA: dirs.data, AGENTBOX_AGENTS: dirs.agents, AGENTBOX_WORK: dirs.work, AGENTBOX_SKILLS: dirs.skills,
  AGENTBOX_TEAM: dirs.team, AGENTBOX_SECRETS: dirs.secrets, AGENTBOX_INTEGRATIONS: dirs.integrations, AGENTBOX_CLI: "/nonexistent/agentbox",
  AGENTBOX_PROGRESS_TICK_MS: "3600000", NO_COLOR: "1",
});

const { all, get, newId, now, run } = await import("../src/db.ts");
const { setPaused } = await import("../src/control.ts");
const A = await import("../src/agents.ts");
const RU = await import("../src/runner.ts");
const R = await import("../src/replies.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A fake query that records each turn's prompt and answers "ok". */
function script() {
  const prompts: string[] = [];
  RU.setQueryForTests(((args: any) => {
    prompts.push(String(args.prompt));
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: "s1" };
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } };
      yield { type: "result", subtype: "success", session_id: "s1", result: "ok", total_cost_usd: 0 };
    })();
  }) as any);
  return prompts;
}
const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 50)); }
};
const idle = (agentId: string) => until(() => !all<any>(`SELECT 1 FROM tasks WHERE agent_id = ? AND status IN ('queued','running')`, agentId).length);
const coder = A.createAgent({ name: "coder", title: "Coder", summary: "codes", model: "sonnet", instructions: "# coder\n", interview: {} });
const other = A.createAgent({ name: "tester", title: "Tester", summary: "tests", model: "sonnet", instructions: "# tester\n", interview: {} });
setPaused(false);
const lastUserMsg = (thread: string) => get<any>(`SELECT * FROM messages WHERE thread_id = ? AND author = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 1`, thread);

test("DM: reply_to is stored with the owner's own text, and the agent's prompt quotes the original", async () => {
  const prompts = script();
  const t = A.spawnInstance(coder.id, { label: "Reply test", createdBy: "owner", asLead: true });
  const thread = A.dmThreadOf(t.id)!;
  RU.sendMessage(t.id, thread, "first question");
  await idle(t.id);
  const agentMsg = get<any>(`SELECT * FROM messages WHERE thread_id = ? AND author = ?`, thread, t.id);
  assert.ok(agentMsg);
  assert.equal(R.checkReplyTo(agentMsg.id, thread), agentMsg.id);
  RU.sendMessage(t.id, thread, "that one is wrong", [], agentMsg.id);
  await idle(t.id);
  const m = lastUserMsg(thread);
  assert.equal(m.content, "that one is wrong");
  assert.equal(m.reply_to, agentMsg.id);
  assert.ok(RU.threadView(thread).messages.some((x: any) => x.id === m.id && x.reply_to === agentMsg.id));
  const view = RU.threadView(thread).messages.find((x: any) => x.id === m.id) as any;
  assert.deepEqual(view.reply_preview, { author: A.getAgent(t.id)!.name, excerpt: "ok" });
  assert.equal((RU.threadView(thread).messages.find((x: any) => x.id === agentMsg.id) as any).reply_preview, undefined);
  const p = prompts[prompts.length - 1];
  assert.match(p, /^\[Replying to coder(?:#\d+)?'s message of \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC:\]\n> ok\n\nthat one is wrong$/);
});

test("no reply_to: the prompt and the stored message are unchanged", async () => {
  const prompts = script();
  const t = A.spawnInstance(coder.id, { label: "Plain", createdBy: "owner", asLead: true });
  const thread = A.dmThreadOf(t.id)!;
  RU.sendMessage(t.id, thread, "hello");
  await idle(t.id);
  assert.equal(prompts[0], "hello");
  assert.equal(lastUserMsg(thread).reply_to, null);
  assert.equal(R.checkReplyTo(undefined, thread), null);
  assert.equal(R.checkReplyTo("", thread), null);
});

test("a long original is cut at 2000 characters, and a multi-line one is quoted line by line", () => {
  const thread = A.dmThreadOf(A.spawnInstance(coder.id, { label: "Long", createdBy: "owner" }).id)!;
  const id = newId();
  run(`INSERT INTO messages (id, thread_id, author, task_id, content, created_at) VALUES (?, ?, 'user', NULL, ?, ?)`, id, thread, "a\nb" + "x".repeat(2500), now());
  const q = R.quoteFor(id);
  assert.match(q, /^\[Replying to the owner's message of /);
  assert.match(q, /\n> a\n> bx+… \(cut\)\n\n$/);
  assert.ok(q.length < 2200);
  assert.equal(R.quoteFor(null), "");
  assert.deepEqual(R.previewOf(id), { author: "You", excerpt: "a" });
  assert.equal(R.previewOf("missing"), null); // the original is gone: the client says "Earlier message"
  assert.equal(R.excerptOf("## **Bold** [a link](http://x) and `code`\nmore"), "Bold a link and code");
  assert.equal(R.excerptOf("y".repeat(300)).length, 120);
  assert.equal(R.excerptOf("Opened PR #42 for coder#1"), "Opened PR #42 for coder#1"); // only a leading # / > is markdown
  assert.equal(R.excerptOf("> quoted #1"), "quoted #1");
  assert.equal(R.excerptOf("# Title #1"), "Title #1");
  assert.equal(R.quoteFor("missing"), "");
});

test("reply_to must be a message of the same thread, or of the same task room", async () => {
  script();
  const root = A.spawnInstance(coder.id, { label: "Room", createdBy: "owner", asLead: true });
  const child = A.spawnInstance(other.id, { label: "Child", createdBy: "agent", parentInstanceId: root.id } as any);
  const stranger = A.spawnInstance(other.id, { label: "Elsewhere", createdBy: "owner", asLead: true });
  const rootThread = A.dmThreadOf(root.id)!, childThread = A.dmThreadOf(child.id)!, strangerThread = A.dmThreadOf(stranger.id)!;
  const mk = (thread: string, author = "user") => { const id = newId(); run(`INSERT INTO messages (id, thread_id, author, task_id, content, created_at) VALUES (?, ?, ?, NULL, 'hi', ?)`, id, thread, author, now()); return id; };
  const inChild = mk(childThread, child.id), inStranger = mk(strangerThread), inRoot = mk(rootThread);
  assert.equal(R.checkReplyTo(inRoot, rootThread), inRoot);
  assert.equal(R.checkReplyTo(inChild, rootThread), inChild); // the room's other thread
  assert.equal(R.checkReplyTo(inRoot, childThread), inRoot);
  assert.throws(() => R.checkReplyTo(inStranger, rootThread), /another conversation/);
  assert.throws(() => R.checkReplyTo("nope", rootThread), /no such message/);
  assert.throws(() => R.checkReplyTo(42, rootThread), /message id/);
  // the quote names the author as the UI does
  assert.match(R.quoteFor(inChild), /Replying to tester(?:#\d+)?'s message/);
});

test("group: every woken member's catch-up prompt carries the quote", async () => {
  const G = await import("../src/groups.ts");
  const prompts = script();
  const g = G.createGroup({ name: "crew", purpose: "", members: [coder.id, other.id], lead: coder.id });
  const first = G.postAsOwner(g.id, "kickoff @coder");
  await until(() => prompts.length >= 1);
  const lead = G.groupInstance(G.getGroup(g.id)!, coder.id);
  await idle(lead.id);
  const reply = get<any>(`SELECT id FROM messages WHERE thread_id = ? AND author = ?`, g.id, lead.id);
  assert.ok(reply);
  const before = prompts.length;
  const m = G.postAsOwner(g.id, "@everyone please redo that", reply.id);
  assert.equal(m.reply_to, reply.id);
  assert.equal(get<any>(`SELECT content, reply_to FROM messages WHERE id = ?`, m.id).content, "@everyone please redo that");
  await until(() => prompts.length >= before + 2);
  const mine = prompts.slice(before);
  assert.equal(mine.length, 2);
  for (const p of mine) assert.match(p, /\*\*Owner:\*\* \[Replying to coder(?:#\d+)?'s message of [^\]]+:\]\n> ok\n\n@everyone please redo that/);
  assert.equal(first.reply_to ?? null, null);
});

test("group: a reply with no @mention goes to the member replied to; mentions win; owner/system/non-member replies go to the lead", async () => {
  const G = await import("../src/groups.ts");
  const third = A.createAgent({ name: "writer", title: "Writer", summary: "writes", model: "sonnet", instructions: "# writer\n", interview: {} });
  const prompts = script();
  const g = G.createGroup({ name: "routing", purpose: "", members: [coder.id, other.id], lead: coder.id });
  const gi = (role: string) => G.groupInstance(G.getGroup(g.id)!, role);
  const turns = (id: string) => all<any>(`SELECT 1 FROM tasks WHERE agent_id = ? AND thread_id = ?`, id, g.id).length;
  const msg = (author: string, content = "hi") => { const id = newId(); run(`INSERT INTO messages (id, thread_id, author, task_id, content, created_at) VALUES (?, ?, ?, NULL, ?, ?)`, id, g.id, author, content, now()); return id; };
  const lead = gi(coder.id), member = gi(other.id);
  const settle = async () => { await idle(lead.id); await idle(member.id); };
  const check = async (text: string, replyTo: string | null, wantLead: number, wantMember: number) => {
    const [l, m] = [turns(lead.id), turns(member.id)];
    G.postAsOwner(g.id, text, replyTo);
    await until(() => turns(lead.id) + turns(member.id) >= l + m + wantLead + wantMember);
    await settle();
    assert.equal(turns(lead.id) - l, wantLead, `lead turns for "${text}"`);
    assert.equal(turns(member.id) - m, wantMember, `member turns for "${text}"`);
  };
  await check("no reply", null, 1, 0);
  await check("to the member", msg(member.id), 0, 1);
  await check("to the member's role id", msg(other.id), 0, 1);
  await check("@coder explicit", msg(member.id), 1, 0);
  await check("to the owner's message", msg("user"), 1, 0);
  await check("to a system message", msg("system"), 1, 0);
  await check("to a guest", msg("guest:Sam"), 1, 0);
  // a removed member / an agent that was never one: lead
  const outsider = A.spawnInstance(third.id, { label: "x", createdBy: "owner", asLead: true });
  await check("to a non-member", msg(outsider.id), 1, 0);
  // guest posts behave the same
  const before = turns(member.id);
  G.postAsGuest(g.id, "Sam", "guest reply", [], msg(member.id));
  await until(() => turns(member.id) > before);
  await settle();
  assert.ok(prompts.length > 0);
});

test("task room: a reply to a sub-instance goes to it; retired → root with a note; no reply_to → root", async () => {
  const prompts = script();
  const root = A.spawnInstance(coder.id, { label: "Room2", createdBy: "owner", asLead: true });
  const child = A.spawnInstance(other.id, { label: "Child2", createdBy: "agent", parentInstanceId: root.id } as any);
  const rootThread = A.dmThreadOf(root.id)!, childThread = A.dmThreadOf(child.id)!;
  const mk = (thread: string, author: string) => { const id = newId(); run(`INSERT INTO messages (id, thread_id, author, task_id, content, created_at) VALUES (?, ?, ?, NULL, 'from child', ?)`, id, thread, author, now()); return id; };
  const post = (text: string, replyTo: string | null) => RU.sendToInstanceOrRoom(A.getAgent(root.id)!, rootThread, text, [], replyTo);
  const childMsg = mk(childThread, child.id);
  const n0 = prompts.length;
  const t1 = post("to child", childMsg);
  assert.equal(t1.agent_id, child.id);
  await until(() => prompts.length > n0); await idle(child.id);
  assert.match(prompts[prompts.length - 1], /Replying to [\s\S]*from child[\s\S]*to child/);
  assert.equal(lastUserMsg(childThread).content, "to child"); // stored in the child's thread, which the room timeline merges
  const t2 = post("plain", null);
  assert.equal(t2.agent_id, root.id);
  await idle(root.id);
  A.retireReplica(child.id);
  const t3 = post("to finished", childMsg);
  assert.equal(t3.agent_id, root.id);
  assert.match(t3.prompt, /^\[The owner replied to .*, which is finished\.\]\n\n\[Replying to/);
  await idle(root.id);
});
