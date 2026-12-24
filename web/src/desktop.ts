/** The agentbox desktop app's one API for the portal (desktop/src/preload/portal.cjs); absent in a browser. */
export type DeviceShareState = "off" | "starting" | "connected" | "reconnecting" | "waiting" | "error";
export type DeviceShare = { state: DeviceShareState; detail: string | null; devices: unknown[] };
export type AgentboxDesktop = {
  version: string;
  devices: { status(): Promise<DeviceShare>; set(on: boolean): Promise<DeviceShare>; onChange(cb: (s: DeviceShare) => void): () => void };
};
declare global { interface Window { agentboxDesktop?: AgentboxDesktop } }

export const desktop = (): AgentboxDesktop | undefined => window.agentboxDesktop;
