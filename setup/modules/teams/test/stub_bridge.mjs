// A stand-in for agentbox's Teams bridge routes (the contract in epic #39), for tests: the extension talks to it
// exactly like it will to the real server. Records what it receives; the test queues outbox items.
//   const stub = await startStub({secret}); stub.url; stub.events; stub.heartbeats; stub.results; stub.queue({...})
import http from "node:http";

export async function startStub({ secret = "test-secret", port = 0 } = {}) {
  const st = { events: [], heartbeats: [], results: [], outbox: [], attachments: [], badAuth: 0, failResults: false, waiters: [], seenIds: new Set() };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const cors = { "Access-Control-Allow-Origin": req.headers.origin || "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" };
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    if (req.headers["x-agentbox-teams-bridge"] !== secret) { st.badAuth++; res.writeHead(401, cors); return res.end(); }
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const json = (code, o) => { res.writeHead(code, { "Content-Type": "application/json", ...cors }); res.end(JSON.stringify(o)); };
      if (req.method === "POST" && u.pathname === "/api/teams/bridge/events") {
        const evs = JSON.parse(body).events || [];
        let accepted = 0;
        for (const e of evs) if (!st.seenIds.has(e.id)) { st.seenIds.add(e.id); st.events.push({ ...e, at: Date.now() }); accepted++; }
        return json(200, { ok: true, accepted });
      }
      if (req.method === "POST" && u.pathname === "/api/teams/bridge/attachment") { st.attachments.push({ ...JSON.parse(body), at: Date.now() }); return json(200, { ok: true }); }
      if (req.method === "POST" && u.pathname === "/api/teams/bridge/heartbeat") { st.heartbeats.push({ ...JSON.parse(body), at: Date.now() }); return json(200, { ok: true }); }
      if (req.method === "GET" && u.pathname === "/api/teams/bridge/outbox") {
        const give = () => { const it = st.outbox.shift(); if (!it) return false; json(200, it); return true; };
        if (give()) return;
        const wait = Math.min(Number(u.searchParams.get("wait") || 25), 25) * 1000;
        const w = { give, t: setTimeout(() => { st.waiters = st.waiters.filter((x) => x !== w); res.writeHead(204, cors); res.end(); }, wait) };
        st.waiters.push(w);
        res.on("close", () => { clearTimeout(w.t); st.waiters = st.waiters.filter((x) => x !== w); });
        w.give = () => { const it = st.outbox.shift(); if (!it) return false; clearTimeout(w.t); json(200, it); return true; };
        return;
      }
      const m = /^\/api\/teams\/bridge\/outbox\/([^/]+)\/result$/.exec(u.pathname);
      if (req.method === "POST" && m) {
        if (st.failResults) return json(503, { error: "down" }); st.results.push({ id: decodeURIComponent(m[1]), ...JSON.parse(body), at: Date.now() }); return json(200, { ok: true }); }
      json(404, { error: "no route" });
    });
  });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  st.url = `http://127.0.0.1:${srv.address().port}`;
  st.queue = (item) => { st.outbox.push(item); for (const w of [...st.waiters]) if (w.give()) { st.waiters = st.waiters.filter((x) => x !== w); break; } };
  st.close = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); });
  return st;
}
