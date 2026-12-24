// The app's own pages only (src/renderer: the window's status page and the Setup window): a fixed list of
// calls into the main process. Portals get no preload.
const { contextBridge, ipcRenderer } = require("electron");

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const EVENTS = new Set(["status", "job", "job:line", "setup:go"]);

contextBridge.exposeInMainWorld("agentbox", {
  status: { get: call("status:get"), retry: call("status:retry"), external: call("status:external"), reconnect: call("status:reconnect") },
  boxes: { save: call("boxes:save"), test: call("boxes:test") },
  setup: { open: call("setup:open") },
  cloud: { status: call("cloud:status"), login: call("cloud:login"), projects: call("cloud:projects"), instances: call("cloud:instances"), defaults: call("cloud:defaults") },
  flow: { create: call("flow:create"), guide: call("flow:guide"), connect: call("flow:connect"), update: call("flow:update") },
  jobs: { get: call("jobs:get"), cancel: call("jobs:cancel") },
  settings: { get: call("settings:get"), set: call("settings:set") },
  on(channel, fn) {
    if (!EVENTS.has(channel)) throw new Error(`unknown event ${channel}`);
    const h = (_e, payload) => fn(payload);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  },
});
