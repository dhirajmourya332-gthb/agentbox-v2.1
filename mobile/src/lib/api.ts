import { fetch as expoFetch } from "expo/fetch";
import * as keyring from "./keyring";
import { base64url, strictEncode } from "../crypto/encoding";
import { isSafeId } from "../crypto/sign";
import type {
  ActivityItem, Agent, Attention, Crew, Roadmap, DisplayHolder, DocumentInfo, Group, Health, HostedService, IntegrationSummary, Note, Progress, Repo, RetiredAgent, Routine,
  RoutineRun, RoutineRunView, RoomView, MessagePage, Skill, SkillDraft, Task, Thread, ThreadData, CleanedText, Usage, WorkRoom, Settings,
} from "./types";

/**
 * Signed client for the mobile gateway. Every request goes to the one gateway origin we paired
 * with, under /m/v1/, with a fresh signature, via expo/fetch with redirect: "error" (the native
 * client is told not to follow redirects; any 3xx is a failure).
 *
 * A 404 on an ordinary request is NOT taken as revocation on its own (an agent can write a broken
 * image link). We then ask whoami; only if whoami also 404s is the device "not recognised", and
 * we stop making requests so the app shows the re-pair screen.
 *
 * Nothing here logs. Response bodies, keys and signatures never reach the console.
 */

let gateway: string | null = null;
let halted = false;
const haltListeners = new Set<() => void>();

export function configure(origin: string | null) {
  gateway = origin;
  halted = false;
  lastConfirmed = 0;
}

export const isHalted = () => halted;

export function onHalt(f: () => void) {
  haltListeners.add(f);
  return () => { haltListeners.delete(f); };
}

function halt() {
  if (halted) return;
  halted = true;
  haltListeners.forEach((f) => f());
}

export class NotRecognizedError extends Error {
  constructor() { super("This phone isn't paired any more."); }
}
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Builds /m/v1/<rest>. Every dynamic segment must be a safe id. */
const seg = (id: string) => {
  if (!isSafeId(id)) throw new Error("Bad id");
  return id;
};

const TIMEOUT_MS = 20_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const CLEAN_TIMEOUT_MS = 60_000;
const WHOAMI = "/m/v1/whoami";

type Res = Awaited<ReturnType<typeof expoFetch>>;

/** One signed request, no interpretation of the status beyond refusing redirects. */
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function rawSigned(method: Method, path: string, body?: unknown, timeout = TIMEOUT_MS): Promise<Res> {
  if (halted) throw new NotRecognizedError();
  if (!gateway) throw new keyring.LockedError();
  if (!path.startsWith("/m/v1/")) throw new Error("Refusing a path outside /m/v1/");
  const text = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = { ...keyring.sign(method, path, text), accept: "application/json" };
  if (text !== undefined) headers["content-type"] = "application/json";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res: Res;
  try {
    res = await expoFetch(gateway + path, { method, headers, body: text, credentials: "omit", redirect: "error", signal: ctrl.signal });
  } catch {
    throw new Error(ctrl.signal.aborted ? "agentbox didn't answer in time." : "Can't reach agentbox. Is Tailscale on?");
  } finally {
    clearTimeout(timer);
  }
  if (res.redirected || (res.status >= 300 && res.status < 400)) throw new Error("Unexpected redirect; refusing the response.");
  return res;
}

// whoami confirmations are shared and briefly cached, so a page of broken images makes one call.
let confirming: Promise<void> | null = null;
let lastConfirmed = 0;

/** After a 404: is this device still recognised? Halts (and throws) only if whoami 404s too. */
async function confirmRecognized(): Promise<void> {
  if (Date.now() - lastConfirmed < 10_000) return;
  confirming ??= (async () => {
    try {
      const res = await rawSigned("GET", WHOAMI);
      if (res.status === 404) { halt(); return; }
      if (res.ok) lastConfirmed = Date.now();
    } catch {
      // Network trouble: not evidence of revocation.
    }
  })().finally(() => { confirming = null; });
  await confirming;
  if (halted) throw new NotRecognizedError();
}

async function signedFetch(method: Method, path: string, body?: unknown, timeout = TIMEOUT_MS): Promise<Res> {
  const res = await rawSigned(method, path, body, timeout);
  if (res.status === 404) {
    if (path === WHOAMI) { halt(); throw new NotRecognizedError(); }
    await confirmRecognized();
    throw new HttpError(404, "Not found.");
  }
  if (res.status === 410) throw new HttpError(410, "Not found. It may have been removed.");
  return res;
}

async function json<T>(method: Method, path: string, body?: unknown, timeout?: number): Promise<T> {
  const res = await signedFetch(method, path, body, timeout);
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string"
      ? (data as { error: string }).error.slice(0, 300)
      : `Request failed (${res.status})`;
    throw new HttpError(res.status, msg);
  }
  return data as T;
}

/** The voice assistant's calls through the unlocked app (lib/assistant.ts); same checks as above. */
export const signedJson = <T>(method: "GET" | "POST", path: string, body?: unknown, timeout?: number) => json<T>(method, path, body, timeout);

/**
 * Best effort: tell the gateway to delete this device (204) before we wipe locally. Never halts,
 * never throws. Needs the key in memory, so it only runs while unlocked.
 */
export async function forgetDevice(): Promise<boolean> {
  if (!keyring.isLoaded() || halted) return false;
  try {
    const res = await rawSigned("POST", "/m/v1/device/forget", undefined, 8_000);
    return res.status === 204 || res.ok;
  } catch {
    return false;
  }
}

/**
 * Push token registration (contract D, gateway-only routes). Best effort like forgetDevice: never
 * halts the app on a 404 (an older server without the route), never throws.
 */
export async function setPushToken(token: string | null): Promise<boolean> {
  if (!keyring.isLoaded() || halted) return false;
  try {
    const res = token
      ? await rawSigned("POST", "/m/v1/device/push-token", { token }, 10_000)
      : await rawSigned("DELETE", "/m/v1/device/push-token", undefined, 8_000);
    return res.ok;
  } catch {
    return false;
  }
}

/** Contract G doesn't pin the list's envelope: accept a bare array or { runs } / { items }. */
const isRun = (x: unknown): x is RoutineRun => {
  const r = x as RoutineRun | null;
  return !!r && typeof r === "object" && isSafeId(r.id) && typeof r.started_at === "string" && typeof r.status === "string";
};
function runList(r: unknown): RoutineRun[] {
  const o = r as { runs?: unknown; items?: unknown } | null;
  const list = Array.isArray(r) ? r : Array.isArray(o?.runs) ? o.runs : Array.isArray(o?.items) ? o.items : [];
  return (list as unknown[]).filter(isRun).map((x) => ({ ...x, members: Array.isArray(x.members) ? x.members : [] }));
}
export { isRun as isRoutineRun };

const q = (path: string) => `?path=${strictEncode(path)}`;

/** A card waiting on the owner (server todos.ts). id is the card id (a question's is its attention id). */
export type TodoKind = "setup" | "approval" | "plan" | "question";
export type Todo = {
  kind: TodoKind; id: string; title: string;
  requested_by: { id: string; name: string } | null;
  workspace: { root_id: string; title: string } | null;
  created_at: string;
  /** The chat message showing the card (null: none was posted). */
  message_id: string | null; thread_id: string | null;
  status: "pending" | "open";
};
export type TodoScope = { room?: string; group?: string; agent?: string };
export type TodoCounts = { total: number; rooms: Record<string, number>; groups: Record<string, number>; agents: Record<string, number> };
const todoQuery = (s: TodoScope) => { const k = (["room", "group", "agent"] as const).find((x) => s[x]); return k ? `?${k}=${encodeURIComponent(s[k]!)}` : ""; };

export const api = {
  whoami: () => json<{ status: "pending" } | { status: "active"; device_id: string; name: string }>("GET", "/m/v1/whoami"),
  state: () => json<{ agents: Agent[]; crews?: Crew[]; usage: Usage | null; groups: Group[]; paused: boolean; display: DisplayHolder; retired: RetiredAgent[] }>("GET", "/m/v1/state"),
  work: () => json<{ live: WorkRoom[]; done: WorkRoom[] }>("GET", "/m/v1/work"),
  settings: () => json<Settings>("GET", "/m/v1/settings"),
  saveSettings: (change: Partial<Pick<Settings, "show_group_workspaces">>) => json<Settings>("PUT", "/m/v1/settings", change),
  roomMessages: (rootId: string, q: { before?: string | null; limit?: number; to?: string }) => {
    const p = new URLSearchParams();
    if (q.to) p.set("to", q.to);
    if (q.before) p.set("before", q.before);
    if (q.limit) p.set("limit", String(q.limit));
    return json<MessagePage>("GET", `/m/v1/work/${seg(rootId)}/messages?${p}`);
  },
  room: (rootId: string) => json<RoomView>("GET", `/m/v1/work/${seg(rootId)}`),
  thread: (id: string, limit?: number) => json<ThreadData>("GET", `/m/v1/threads/${seg(id)}${limit ? `?limit=${limit}` : ""}`),
  threadMessages: (id: string, before: string | null) => json<ThreadData>("GET", `/m/v1/threads/${seg(id)}/messages${before ? `?before=${encodeURIComponent(before)}` : ""}`),
  routines: () => json<Routine[]>("GET", "/m/v1/routines"),
  control: () => json<{ paused: boolean; display: DisplayHolder; running: number }>("GET", "/m/v1/control"),
  newTask: (roleId: string, text: string, title?: string, images?: string[], tags?: string[]) =>
    json<Agent>("POST", "/m/v1/work", { role_id: roleId, text, title, images, tags: tags?.length ? tags : undefined }),
  workTags: () => json<{ tags: { tag: string; n: number }[] }>("GET", "/m/v1/work-tags"),
  setWorkTags: (workId: string, tags: string[]) => json<{ id: string; tags: string[] }>("PATCH", `/m/v1/work/${seg(workId)}/tags`, { tags }),
  send: (threadId: string, text: string, images?: string[], replyTo?: string) =>
    json<unknown>("POST", `/m/v1/threads/${seg(threadId)}/messages`, { text, images, reply_to: replyTo }),
  stop: (taskId: string) => json<unknown>("POST", `/m/v1/tasks/${seg(taskId)}/stop`),
  stopRoom: (roomId: string) => json<unknown>("POST", `/m/v1/rooms/${seg(roomId)}/stop`),
  finishTask: (instanceId: string, opts?: { close?: boolean }) => json<{ finished: number }>("POST", `/m/v1/agents/${seg(instanceId)}/done`, opts?.close ? { close: true } : undefined),
  pauseAll: (stopRunning: boolean) => json<unknown>("POST", "/m/v1/pause", { stopRunning }),
  group: (id: string) => json<{ runningTurns: number; openTurns: number }>("GET", `/m/v1/groups/${id}`),
  pauseGroup: (id: string, stopRunning: boolean) => json<unknown>("POST", `/m/v1/groups/${id}/pause`, { stopRunning }),
  resumeGroup: (id: string) => json<unknown>("POST", `/m/v1/groups/${id}/resume`),
  resumeAll: () => json<unknown>("POST", "/m/v1/resume"),
  runRoutine: (id: string) => json<{ started: boolean; routine: Routine }>("POST", `/m/v1/routines/${seg(id)}/run`),
  upload: (name: string, type: string, data: string) =>
    json<{ path: string; name: string; size: number }>("POST", "/m/v1/uploads", { name, type, data }, UPLOAD_TIMEOUT_MS),
  // Contracts A and B: live progress and "needs you".
  progress: () => json<Progress[]>("GET", "/m/v1/progress"),
  todos: (scope: TodoScope = {}) => json<{ todos: Todo[] }>("GET", `/m/v1/todos${todoQuery(scope)}`),
  todoCounts: () => json<TodoCounts>("GET", "/m/v1/todos/counts"),
  attention: () => json<{ items: Attention[] }>("GET", "/m/v1/attention"),
  attentionAnswered: (id: string) => json<unknown>("POST", `/m/v1/attention/${seg(id)}/answered`),
  attentionSeen: (id: string) => json<unknown>("POST", `/m/v1/attention/${seg(id)}/seen`),
  attentionSeenAll: () => json<unknown>("POST", "/m/v1/attention/seen-all"),
  /** Newest first (the portal's board). Top-level work is depth 0. */
  tasks: (limit = 60) => json<Task[]>("GET", `/m/v1/tasks?limit=${Math.max(1, Math.min(200, Math.floor(limit)))}`),
  roomDocuments: (rootId: string) => json<DocumentInfo[]>("GET", `/m/v1/work/${seg(rootId)}/documents`),
  departments: (groupId: string) => json<{ connections: { id: string; group: { id: string; name: string } }[]; requests: { id: string; status: string }[] }>("GET", `/m/v1/groups/${seg(groupId)}/departments`),
  /** The group's lead instance (its roadmaps hang off it). */
  groupLead: (groupId: string) => json<{ lead_instance_id: string | null }>("GET", `/m/v1/groups/${seg(groupId)}/workspaces`),
  groupDocuments: (groupId: string) => json<DocumentInfo[]>("GET", `/m/v1/groups/${seg(groupId)}/documents`),
  // Contract G: routine runs. `active` returns them all; `archive` is newest first, paged with `before`.
  routineRuns: (opts: { state: "active" | "archive"; routineId?: string; before?: string; limit?: number }) => {
    const qs = [`state=${opts.state}`];
    if (opts.routineId) qs.push(`routine_id=${seg(opts.routineId)}`);
    if (opts.before) qs.push(`before=${strictEncode(opts.before)}`);
    if (opts.limit) qs.push(`limit=${Math.max(1, Math.min(100, Math.floor(opts.limit)))}`);
    return json<unknown>("GET", `/m/v1/routine-runs?${qs.join("&")}`).then(runList);
  },
  routineRun: (id: string) => json<RoutineRunView>("GET", `/m/v1/routine-runs/${seg(id)}`),
  // Voice v2. Only text goes to agentbox (the phone did the recognition); it never sends anything.
  cleanVoice: (body: { text: string; purpose: "task" | "message"; agent_id?: string; lang?: string }) =>
    json<CleanedText>("POST", "/m/v1/voice/clean", body, CLEAN_TIMEOUT_MS),
  // Web parity (v2.1). Older agentboxes answer these with 404/410: screens say "not available".
  takeScreen: () => json<unknown>("POST", "/m/v1/display/take"),
  releaseScreen: () => json<unknown>("POST", "/m/v1/display/release"),
  screenInput: (input:
    | { kind: "tap"; x: number; y: number; button?: "left" | "right"; double?: boolean }
    | { kind: "scroll"; x: number; y: number; dir: "up" | "down"; amount?: number }
    | { kind: "text"; text: string }
    | { kind: "key"; key: string }) => json<{ ok: true }>("POST", "/m/v1/screen/input", input),
  health: () => json<Health>("GET", "/m/v1/health"),
  activity: (limit = 150) => json<ActivityItem[]>("GET", `/m/v1/activity?limit=${Math.max(1, Math.min(500, Math.floor(limit)))}`),
  allDocuments: () => json<(DocumentInfo & { role: string })[]>("GET", "/m/v1/documents"),
  agentDocuments: (agentId: string) => json<DocumentInfo[]>("GET", `/m/v1/agents/${seg(agentId)}/documents`),
  agentThreads: (agentId: string) => json<Thread[]>("GET", `/m/v1/agents/${seg(agentId)}/threads`),
  notes: (instanceId: string) => json<{ room_id: string; notes: Note[] }>("GET", `/m/v1/work/${seg(instanceId)}/notes`),
  addNote: (instanceId: string, body: string) => json<Note>("POST", `/m/v1/work/${seg(instanceId)}/notes`, { body }),
  updateNote: (id: string, body: string) => json<Note>("PATCH", `/m/v1/notes/${seg(id)}`, { body }),
  deleteNote: (id: string) => json<unknown>("DELETE", `/m/v1/notes/${seg(id)}`),
  /** archived: everything incl. hidden, done and archived (all-roadmaps section); strip: only active, not hidden. */
  taskRoadmaps: (instanceId: string, opts: { archived?: boolean; strip?: boolean } = {}) =>
    json<{ root_id: string; roadmaps: Roadmap[] }>("GET", `/m/v1/agents/${seg(instanceId)}/roadmaps${opts.archived ? "?archived=1" : opts.strip ? "?strip=1" : ""}`),
  hideRoadmap: (id: string, hidden: boolean) => json<Roadmap>("PATCH", `/m/v1/roadmaps/${seg(id)}`, { hidden }),
  hosted: () => json<{ services: HostedService[] }>("GET", "/m/v1/hosting"),
  stopHosted: (id: string) => json<HostedService>("POST", `/m/v1/hosting/${seg(id)}/stop`),
  integrations: () => json<{ integrations: IntegrationSummary[]; error: string | null }>("GET", "/m/v1/integrations/summary"),
  repos: () => json<{ repos: Repo[] }>("GET", "/m/v1/repos"),
  skills: () => json<{ skills: Skill[]; drafts: SkillDraft[] }>("GET", "/m/v1/skills"),
};

export type { Task };

// --- images -----------------------------------------------------------------------------------

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const cache = new Map<string, string>();
const CACHE_MAX = 24;
keyring.onWipe(() => cache.clear());

/**
 * Loads a file from /m/v1/file with a signed GET and returns a data: URI. We fetch it ourselves
 * instead of handing signed headers to <Image>, so each load gets a fresh signature, redirects are
 * refused, the image never lands in the image library's disk cache, and a 404 (e.g. an agent's
 * broken link) just shows a placeholder after the whoami check.
 * The in-memory cache is wiped when the app locks.
 */
export async function loadImage(filePath: string): Promise<string> {
  const hit = cache.get(filePath);
  if (hit) return hit;
  const res = await signedFetch("GET", `/m/v1/file${q(filePath)}`);
  if (!res.ok) throw new HttpError(res.status, "Couldn't load the image");
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!/^image\/(png|jpeg|gif|webp)$/.test(type)) throw new Error("Not an image");
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_IMAGE_BYTES) throw new Error("Image too large");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("Image too large");
  const b64 = base64url(bytes).replace(/-/g, "+").replace(/_/g, "/");
  const uri = `data:${type};base64,${b64}${"=".repeat((4 - (b64.length % 4)) % 4)}`;
  if (!keyring.isLoaded()) throw new keyring.LockedError(); // locked while loading: don't cache
  cache.set(filePath, uri);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return uri;
}

/**
 * One frame of the shared screen (signed GET, JPEG) as a data: URI. Never cached: every call is a
 * fresh frame, and it's dropped with the screen. `width` is the frame's width in pixels.
 */
export async function loadScreen(width: number): Promise<string> {
  const w = Math.max(320, Math.min(1920, Math.round(width)));
  const res = await signedFetch("GET", `/m/v1/screen/snapshot?w=${w}`);
  if (!res.ok) {
    const data: unknown = await res.json().catch(() => ({}));
    const msg = data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : `Couldn't load the screen (${res.status})`;
    throw new HttpError(res.status, msg.slice(0, 300));
  }
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "image/jpeg") throw new Error("Not an image");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("Frame too large");
  if (!keyring.isLoaded()) throw new keyring.LockedError();
  const b64 = base64url(bytes).replace(/-/g, "+").replace(/_/g, "/");
  return `data:image/jpeg;base64,${b64}${"=".repeat((4 - (b64.length % 4)) % 4)}`;
}

// --- text documents ---------------------------------------------------------------------------

const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/** A text document from /m/v1/file (signed GET) for the read-only viewer. Held in memory only. */
export async function loadText(filePath: string): Promise<string> {
  const res = await signedFetch("GET", `/m/v1/file${q(filePath)}`);
  if (!res.ok) throw new HttpError(res.status, "Couldn't load the document");
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!/^text\//.test(type) && !/^application\/(json|xml|yaml|x-yaml|octet-stream)$/.test(type)) throw new Error("Not a text document");
  const tooBig = "Too large to show on the phone. Open it on the Mac.";
  if (Number(res.headers.get("content-length") ?? 0) > MAX_TEXT_BYTES) throw new Error(tooBig);
  const text = await res.text();
  if (text.length > MAX_TEXT_BYTES) throw new Error(tooBig);
  if (!keyring.isLoaded()) throw new keyring.LockedError(); // locked while loading
  return text;
}

// --- live events ------------------------------------------------------------------------------

export type EventSocket = { close: () => void };

/** React Native's WebSocket takes a third argument with headers (the DOM typings don't know). */
const RNWebSocket = WebSocket as unknown as new (url: string, protocols: string[], options: { headers: Record<string, string> }) => WebSocket;

/**
 * The signed WebSocket for live events. Reconnects with backoff; each attempt is signed afresh.
 * After a drop we ask whoami, so a revoked device is noticed (404 → halt) instead of retrying.
 */
export function connectEvents(handlers: {
  onEvent: (e: { type: string; [k: string]: unknown }) => void;
  onOpen: () => void;
  onClose: () => void;
}): EventSocket {
  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let attempt = 0;

  const open = () => {
    if (closed || halted || !gateway) return;
    const path = "/m/v1/events";
    let headers: Record<string, string>;
    try {
      headers = { ...keyring.sign("GET", path) };
    } catch {
      return; // locked
    }
    // React Native's Android WebSocket adds `Origin: https://<host>` unless one is given. The
    // gateway refuses requests with an Origin, so send it empty (see the protocol notes).
    headers.origin = "";
    const socket = new RNWebSocket(gateway.replace(/^https:/, "wss:") + path, [], { headers });
    ws = socket;
    socket.onopen = () => {
      attempt = 0;
      handlers.onOpen();
    };
    socket.onmessage = (m) => {
      if (typeof m.data !== "string" || m.data.length > 4_000_000) return;
      try {
        const e = JSON.parse(m.data);
        if (e && typeof e === "object" && typeof e.type === "string") handlers.onEvent(e);
      } catch { /* ignore malformed */ }
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      handlers.onClose();
      if (closed || halted) return;
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5));
      timer = setTimeout(() => {
        api.whoami().then(open, (err) => { if (!(err instanceof NotRecognizedError)) open(); });
      }, delay);
    };
  };
  open();
  return {
    close: () => {
      closed = true;
      clearTimeout(timer);
      const s = ws;
      ws = null;
      s?.close();
    },
  };
}

// --- pairing (the one unsigned request) -------------------------------------------------------

export async function claimPairing(origin: string, body: { code: string; public_key: string; device_name: string; app_version: string }) {
  const url = `${origin}/m/pair/claim`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res: Res;
  try {
    res = await expoFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      credentials: "omit",
      redirect: "error",
      signal: ctrl.signal,
    });
  } catch {
    throw new Error("Can't reach agentbox at that address. Is Tailscale on, on this phone?");
  } finally {
    clearTimeout(timer);
  }
  if (res.redirected || (res.status >= 300 && res.status < 400)) throw new Error("Unexpected redirect; refusing.");
  if (res.status !== 202) {
    throw new Error("That pairing code didn't work. Codes last 2 minutes and work once; make a new one in the portal.");
  }
  const data = (await res.json().catch(() => null)) as { device_id?: unknown; fingerprint?: unknown; status?: unknown } | null;
  if (!data || !isSafeId(data.device_id) || typeof data.fingerprint !== "string") {
    throw new Error("agentbox sent an unexpected reply.");
  }
  return { deviceId: data.device_id, fingerprint: data.fingerprint };
}
