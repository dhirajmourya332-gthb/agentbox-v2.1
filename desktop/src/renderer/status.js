// The window's own page: what shows while the portal isn't (it covers this page once it has loaded):
// loading, the tunnel opening, or "couldn't open". The main process says which.

const A = window.agentbox;
const app = document.getElementById("app");

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}

const spinner = () => h("span", { class: "spin", "aria-hidden": "true" });

function render(s) {
  let body = null;
  if (s.kind === "loading") body = h("p", { class: "msg" }, spinner(), ` Loading ${s.name}…`);
  else if (s.kind === "tunnel") body = h("p", { class: "msg" }, spinner(), ` Opening the tunnel to ${s.instance ?? s.name}…`);
  else if (s.kind === "error") {
    body = h("div", { class: "failed" },
      h("h1", { tabindex: "-1" }, `Couldn't open ${s.name}`),
      h("p", { class: "hint" }, s.error),
      h("div", { class: "row center" },
        h("button", { class: "btn primary", onclick: () => A.status.retry() }, "Try again"),
        h("button", { class: "btn", onclick: () => A.status.external() }, "Open in Browser"),
        s.cloud ? h("button", { class: "btn", onclick: () => A.status.reconnect().catch(() => {}) }, "Reconnect") : null));
  }
  app.replaceChildren(...(body ? [body] : []));
  if (s.kind === "error") app.querySelector("h1")?.focus();
}

A.on("status", render);
A.status.get().then(render);
