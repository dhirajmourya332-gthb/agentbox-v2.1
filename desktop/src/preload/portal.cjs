// The portal's preload (the agentbox's own web page, sandboxed, context-isolated). Exactly one API:
// window.agentboxDesktop. Its presence is how the portal knows it runs in the app. The main process
// re-checks who is asking on every call (src/main/portal-api.mjs).
const { contextBridge, ipcRenderer } = require("electron");

const version = (process.argv.find((a) => a.startsWith("--agentbox-desktop-version=")) ?? "").split("=")[1] ?? "";

contextBridge.exposeInMainWorld("agentboxDesktop", {
  version,
  devices: {
    status: () => ipcRenderer.invoke("agentbox-desktop:devices:status"),
    set: (on) => ipcRenderer.invoke("agentbox-desktop:devices:set", on === true),
    onChange(cb) {
      if (typeof cb !== "function") throw new Error("onChange needs a function");
      const h = (_e, status) => cb(status);
      ipcRenderer.on("agentbox-desktop:devices:change", h);
      return () => ipcRenderer.removeListener("agentbox-desktop:devices:change", h);
    },
  },
});
