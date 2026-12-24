// The Setup window: first run, Add an agentbox, and the progress of what the app does for you
// (create, connect, update, Google Cloud sign-in). One small window, in the portal's look.
// window.agentbox is the preload's API.

import { addHome, viewKey } from "./nav.mjs";

const A = window.agentbox;
const app = document.getElementById("app");
const live = document.getElementById("live");

const state = {
  view: { kind: "welcome" }, busy: false, error: null,
  forms: {}, // per view: what's typed so far
  cloud: null, instances: [], defaults: { zones: [], vm: {} }, settings: {},
  job: null, lines: [], outputOpen: false, back: null, lastStep: null,
  home: "welcome", shownKey: null, lastFocus: null, // where the add forms go Back to; the view whose heading last took focus
};

// --- a tiny DOM helper -----------------------------------------------------------------------------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = !!v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
const form = (key) => (state.forms[key] ??= {});
const input = (key, field, attrs = {}) => h("input", {
  class: "text", id: `${key}-${field}`, value: form(key)[field] ?? attrs.value ?? "", ...attrs,
  oninput: (e) => { form(key)[field] = e.target.value; attrs.oninput?.(e); },
});
const select = (key, field, options, attrs = {}) => h("select", {
  class: "text", id: `${key}-${field}`, ...attrs,
  onchange: (e) => { form(key)[field] = e.target.value; attrs.onchange?.(e); render(); },
}, options.map(([v, label]) => h("option", { value: v, selected: (form(key)[field] ?? attrs.default) === v || undefined }, label)));

const cleanError = (e) => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const go = (view) => { state.view = view; state.error = null; state.job = null; render(); };
async function act(fn) {
  state.busy = true; state.error = null; render();
  try { return await fn(); } catch (e) { state.error = cleanError(e); } finally { state.busy = false; render(); }
}

// --- jobs ---------------------------------------------------------------------------------------------
async function showJob(id) {
  state.view = { kind: "job", id };
  state.error = null;
  state.job = null;
  state.lines = [];
  state.outputOpen = false;
  render();
  const full = await A.jobs.get(id);
  if (state.view.kind !== "job" || state.view.id !== id) return;
  if (full) { state.job = full; state.lines = full.lines ?? []; state.outputOpen = full.state === "failed"; }
  render();
}
/** Start a job and show it (the window switches to progress). */
const startJob = (start, back) => act(async () => { state.back = back ?? null; await showJob(await start()); });

A.on("job", (j) => {
  if (state.view.kind !== "job" || j.id !== state.view.id) return;
  const was = state.job?.state;
  state.job = { ...state.job, ...j };
  if (j.state === "failed" && was !== "failed") state.outputOpen = true; // opens by itself when the job fails
  render();
});
A.on("job:line", ({ id, text }) => {
  if (state.view.kind !== "job" || id !== state.view.id) return;
  state.lines.push(text);
  const log = document.getElementById("log");
  if (log) { const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40; log.append(text + "\n"); if (stick) log.scrollTop = log.scrollHeight; }
});
A.on("setup:go", ({ view, job }) => { if (job) void showJob(job); else { state.home = view === "welcome" ? "welcome" : "add"; go(addHome(state.home)); } });

const mmss = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
// The running step's timer: only its text changes each second, never announced.
setInterval(() => {
  const el = document.getElementById("elapsed");
  if (el) el.textContent = ` · ${mmss(Date.now() - Number(el.dataset.at))}`;
}, 1000);

// --- pieces ----------------------------------------------------------------------------------------------
function page(title, ...kids) {
  document.title = title;
  return h("div", { class: "page" }, ...kids, state.error ? h("div", { class: "error-box", role: "alert" }, state.error) : null);
}
const back = (to) => h("button", { class: "btn ghost sm back", onclick: () => go(to) }, "← Back");

function addChoices() {
  return h("div", { class: "cards" },
    h("button", { class: "choice", onclick: () => go({ kind: "add-url" }) }, h("strong", null, "Connect by address"),
      h("span", { class: "hint" }, "Its portal address, e.g. https://agentbox.your-tailnet.ts.net. This computer must be on your tailnet.")),
    h("button", { class: "choice", onclick: () => go({ kind: "add-gcp", mode: "existing" }) }, h("strong", null, "A VM on Google Cloud"),
      h("span", { class: "hint" }, "An agentbox you already run on Compute Engine: the app reads its address, or tunnels to it through IAP.")),
    h("button", { class: "choice", onclick: () => go({ kind: "add-gcp", mode: "create" }) }, h("strong", null, "Create a new agentbox"),
      h("span", { class: "hint" }, "On Google Cloud: the VM (no open ports), the install, then the setup guide, all from here.")));
}

const welcome = () => page("Welcome to agentbox", h("h1", null, "Welcome to agentbox"), h("p", { class: "lede" }, "Add your agentbox to start."), addChoices());
const addPanel = () => page("Add an agentbox", h("h1", null, "Add an agentbox"), addChoices());

function addUrlPanel() {
  const f = form("url");
  return page("Connect by address", back(addHome(state.home)), h("h1", null, "Connect by address"),
    h("div", { class: "card" },
      h("div", { class: "field" }, h("label", { for: "url-url" }, "Portal address"), input("url", "url", { placeholder: "https://agentbox.your-tailnet.ts.net" })),
      h("div", { class: "field" }, h("label", { for: "url-name" }, "Name"), input("url", "name", { placeholder: "mumbai" }), h("span", { class: "hint" }, "Short, for the menu and the CLI's --profile.")),
      f.tested ? h("div", { class: f.tested.ok ? "ok-box" : "warn-box", role: "status" }, f.tested.ok ? `The portal answers (${f.tested.access ?? "access"} mode).` : f.tested.error) : null,
      h("div", { class: "row" },
        h("button", { id: "btn-test", class: "btn", disabled: state.busy || undefined, onclick: () => act(async () => { f.tested = await A.boxes.test(f.url ?? ""); }) }, "Test"),
        h("button", { id: "btn-add", class: "btn primary", disabled: state.busy || undefined, onclick: () => act(async () => {
          const b = await A.boxes.save((f.name ?? "").trim(), { url: f.url });
          state.forms.url = {};
          await A.setup.open(b.name); // opens it in the main window; this window closes
        }) }, "Add"))));
}

async function loadCloud() {
  state.cloud = await A.cloud.status();
  state.defaults = await A.cloud.defaults();
  state.settings = await A.settings.get();
  render();
}

const cloudOf = (f) => ({ provider: "gcp", configuration: f.configuration || undefined, project: f.project || undefined, zone: f.zone || state.defaults.vm.zone, instance: (f.instance ?? "").trim() });

function gcpPanel(mode) {
  const key = `gcp-${mode}`;
  const f = form(key);
  const title = mode === "create" ? "Create a new agentbox" : "A VM on Google Cloud";
  if (!state.cloud) { void loadCloud(); return page(title, back(addHome(state.home)), h("h1", null, title), h("p", { class: "hint" }, h("span", { class: "spin" }), " Looking for gcloud…")); }
  const c = state.cloud;
  const here = { kind: "add-gcp", mode };
  const signIn = h("div", { class: "card" },
    h("h2", null, "1. Google Cloud on this computer"),
    !c.installed ? h("div", { class: "warn-box" }, "gcloud isn't installed. Install the Google Cloud CLI (cloud.google.com/sdk/docs/install), then ", h("button", { class: "btn sm", onclick: () => { state.cloud = null; render(); } }, "Check again"))
      : c.account ? h("div", { class: "ok-box" }, `Signed in as ${c.account}.`)
      : h("div", { class: "row" }, h("span", null, "Not signed in."), h("button", { class: "btn primary sm", onclick: () => startJob(() => A.cloud.login(), here) }, "Sign in (opens your browser)")),
    c.configurations.length > 1 ? h("div", { class: "field" }, h("label", { for: `${key}-configuration` }, "gcloud configuration"),
      select(key, "configuration", [["", "The active one"], ...c.configurations.map((x) => [x.name, `${x.name}${x.project ? ` · ${x.project}` : ""}${x.account ? ` · ${x.account}` : ""}`])])) : null);
  const where = h("div", { class: "card" },
    h("h2", null, mode === "create" ? "2. The new VM" : "2. Which VM"),
    h("div", { class: "grid2" },
      h("div", { class: "field" }, h("label", { for: `${key}-project` }, "Project id"), input(key, "project", { placeholder: c.configurations.find((x) => x.name === f.configuration || (!f.configuration && x.active))?.project ?? "my-project" }),
        h("span", { class: "hint" }, "Empty: the configuration's project.")),
      h("div", { class: "field" }, h("label", { for: `${key}-zone` }, "Zone"), select(key, "zone", state.defaults.zones.map((z) => [z, z]), { default: state.defaults.vm.zone }),
        h("span", { class: "hint" }, "Near you: tools that talk to devices over the bridge need a short round trip.")),
      h("div", { class: "field" }, h("label", { for: `${key}-instance` }, "VM name"), input(key, "instance", { placeholder: "agentbox-mumbai" })),
      h("div", { class: "field" }, h("label", { for: `${key}-name` }, "Name in this app"), input(key, "name", { placeholder: "mumbai" }))),
    mode === "existing" ? h("div", { class: "row" },
      h("button", { id: "btn-list", class: "btn sm", disabled: state.busy || !c.account || undefined, onclick: () => act(async () => { state.instances = await A.cloud.instances(cloudOf(f)); }) }, "List VMs"),
      state.instances.map((i) => h("button", { class: "btn sm ghost", onclick: () => { f.instance = i.name; f.zone = i.zone; f.name ??= i.name.replace(/^agentbox-/, ""); render(); } }, `${i.name} (${i.zone}, ${i.status.toLowerCase()})`))) : null,
    mode === "create" ? h("div", { class: "grid2" },
      h("div", { class: "field" }, h("label", { for: `${key}-machine` }, "Machine type"), input(key, "machine", { placeholder: state.defaults.vm.machineType })),
      h("div", { class: "field" }, h("label", { for: `${key}-disk` }, "Disk (GB)"), input(key, "disk", { placeholder: String(state.defaults.vm.diskGb), inputmode: "numeric" }))) : null,
    mode === "create" ? h("p", { class: "hint" }, "The VM gets no open ports: SSH only from Google's IAP range, and the portal through Tailscale (or an IAP tunnel). Creating it is billed to the project.") : null,
    mode === "create" ? h("details", { id: "adv-toggle", class: "advanced", open: f.advancedOpen || undefined, ontoggle: (e) => { f.advancedOpen = e.target.open; } },
      h("summary", null, "Advanced"),
      h("div", { class: "field" }, h("label", { for: `${key}-repoUrl` }, "agentbox repository"), input(key, "repoUrl", { value: state.settings.repoUrl }), h("span", { class: "hint" }, "What gets installed on the new VM."))) : null);
  const run = h("div", { class: "row" },
    h("button", { id: "btn-create", class: "btn primary", disabled: state.busy || !c.account || undefined, onclick: () => startJob(async () => {
      const name = (f.name || f.instance || "").trim().replace(/^agentbox-/, "");
      const cloud = cloudOf(f);
      if (mode === "create") {
        if (f.repoUrl && f.repoUrl !== state.settings.repoUrl) state.settings = await A.settings.set({ repoUrl: f.repoUrl });
        return A.flow.create({ name, cloud, vm: { machineType: f.machine || undefined, diskGb: f.disk ? Number(f.disk) : undefined } });
      }
      return A.flow.connect(name, cloud);
    }) }, mode === "create" ? "Create and install" : "Connect"),
    mode === "existing" ? h("span", { class: "hint" }, "Reads its access settings over IAP SSH: a Tailscale or Cloudflare address, or else a tunnel.") : null);
  return page(title, back(addHome(state.home)), h("h1", null, title),
    h("p", { class: "lede" }, mode === "create" ? "Everything the README's terminal steps did: the VM, the install, then the setup guide in a window here." : "Uses your gcloud sign-in; nothing is opened on the VM."),
    signIn, where, run);
}

// --- job progress ----------------------------------------------------------------------------------------------
const MARK = { done: "✓", running: "▸", failed: "✕", waiting: "!" };

function jobPanel() {
  const j = state.job;
  if (!j) return page("agentbox", h("p", { class: "hint" }, h("span", { class: "spin" }), " Loading…"));
  const m = j.meta ?? {};
  const running = j.state === "running";
  const failed = j.state === "failed" || j.state === "cancelled";
  const step = running ? j.steps.findLast((s) => s.state === "running") : null;
  if (step && step.title !== state.lastStep) { state.lastStep = step.title; live.textContent = step.title; } // only step changes are announced
  const retry = () => ({
    create: () => A.flow.create({ name: m.box, cloud: m.cloud, vm: m.vm }), connect: () => A.flow.connect(m.box, m.cloud),
    update: () => A.flow.update(m.box), guide: () => A.flow.guide(m.box, m.cloud), login: () => A.cloud.login(),
  }[j.kind]);
  const log = h("pre", { class: "log", id: "log", tabindex: "0" }, state.lines.join("\n") + "\n");
  queueMicrotask(() => { log.scrollTop = log.scrollHeight; });
  return page(j.heading, h("h1", null, j.heading),
    h("ul", { class: "steps" }, j.steps.map((s) => h("li", null,
      h("span", { class: `mark ${s.state}`, "aria-hidden": "true" }, MARK[s.state] ?? "·"),
      h("span", { class: "sr-only" }, ({ done: "Done: ", running: "Running: ", failed: "Failed: ", waiting: "Your turn: " })[s.state] ?? ""),
      h("span", null, s.title, s === step ? h("span", { id: "elapsed", "data-at": String(Date.parse(s.at)) }, ` · ${mmss(Date.now() - Date.parse(s.at))}`) : null)))),
    running ? h("div", { class: "row" }, h("button", { id: "btn-cancel", class: "btn ghost", onclick: () => A.jobs.cancel(j.id) }, "Cancel")) : null,
    failed ? h("div", { class: "error-box", role: "alert" }, j.state === "cancelled" ? "Cancelled." : j.error) : null,
    failed && j.signin ? h("div", { class: "row" }, h("button", { class: "btn primary", onclick: () => startJob(() => A.cloud.login(), { kind: "retry", run: retry() }) }, "Sign in to Google Cloud"))
      : failed && retry() ? h("div", { class: "row" }, h("button", { id: "btn-retry", class: "btn primary", disabled: state.busy || undefined, onclick: () => startJob(retry()) }, "Retry"), h("span", { class: "hint" }, "Steps already done are skipped.")) : null,
    j.state === "done" && (j.kind === "create" || j.kind === "guide") ? h("div", { class: "card" },
      h("h2", null, "When the guide says Finish"),
      h("p", { class: "hint" }, "Connect reads the address the guide set up (Tailscale or Cloudflare), or opens a tunnel, and adds it to your agentboxes."),
      h("div", { class: "row" },
        h("button", { id: "btn-connect", class: "btn primary", onclick: () => startJob(() => A.flow.connect(m.box, m.cloud)) }, `Connect “${m.box}”`),
        h("button", { class: "btn", onclick: () => startJob(() => A.flow.guide(m.box, m.cloud)) }, "Open the guide again"))) : null,
    j.state === "done" && j.kind === "connect" ? h("div", { class: "row" }, h("button", { class: "btn primary", onclick: () => act(() => A.setup.open(m.box)) }, `Open “${m.box}”`)) : null,
    j.state === "done" && j.kind === "update" ? h("div", { class: "row" }, h("span", null, `“${m.box}” is up to date.`), h("button", { class: "btn", onclick: () => window.close() }, "Close")) : null,
    j.state === "done" && j.kind === "login" ? h("div", { class: "row" }, h("button", { class: "btn primary", onclick: () => { state.cloud = null; const b = state.back; if (b?.kind === "retry") void startJob(b.run); else go(b ?? addHome(state.home)); } }, "Continue")) : null,
    h("details", { id: "out-toggle", class: "output", open: state.outputOpen || undefined, ontoggle: (e) => { state.outputOpen = e.target.open; } }, h("summary", null, "Show output"), log));
}

// --- render ------------------------------------------------------------------------------------------------------
function render() {
  const el0 = document.activeElement;
  if (el0 && app.contains(el0)) state.lastFocus = focusKey(el0);
  const focused = el0 ? focusKey(el0) : null;
  const sel = focused && el0.id ? [el0.selectionStart, el0.selectionEnd] : null;
  const v = state.view;
  app.replaceChildren(v.kind === "welcome" ? welcome() : v.kind === "add" ? addPanel() : v.kind === "add-url" ? addUrlPanel()
    : v.kind === "add-gcp" ? gcpPanel(v.mode) : v.kind === "job" ? jobPanel() : welcome());
  // A new view: its heading takes focus (screen readers announce it, keyboard users start at the top).
  const key = viewKey(v);
  const heading = app.querySelector("h1");
  if (heading) heading.tabIndex = -1;
  if (key !== state.shownKey) { if (!heading) return; /* still loading: no heading yet */ state.shownKey = key; state.lastFocus = null; heading?.focus(); return; }
  // Same view re-rendered: put focus back where it was (the element is rebuilt, so find it by id), else on the heading.
  // Focus the user left (body) is only reclaimed if it was in this window's content before; a field being typed in stays put.
  const el = focused && focused !== "h1" ? focusTarget(focused) : null;
  if (el && !el.disabled) { el.focus(); try { if (sel && el.setSelectionRange) el.setSelectionRange(sel[0], sel[1]); } catch { /* not a text field */ } return; }
  if (state.lastFocus && !app.contains(document.activeElement)) {
    const back = state.lastFocus === "h1" ? heading : focusTarget(state.lastFocus);
    if (back?.disabled && state.busy) return; // a button that disables while working: keep the memory, restore when it ends
    (back && !back.disabled ? back : heading)?.focus();
  }
}
// A focused <summary> (Show output, Advanced) is remembered as its <details>' id.
const focusKey = (el) => (el.tagName === "H1" ? "h1" : el.id || el.closest("details[id]")?.id || "h1");
const focusTarget = (key) => { const e = document.getElementById(key); return e?.tagName === "DETAILS" ? e.querySelector("summary") : e; };
document.addEventListener("focusin", (e) => { if (app.contains(e.target)) state.lastFocus = focusKey(e.target); });

// Escape = Back on the forms.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const v = state.view.kind;
  if (v === "add-url" || v === "add-gcp") go(addHome(state.home));
});

(async () => {
  const q = new URLSearchParams(location.search);
  if (q.get("job")) return showJob(q.get("job"));
  state.home = q.get("view") === "add" ? "add" : "welcome";
  go(addHome(state.home));
})();
