import { explain, ipcMessage } from "./deviceErrors.ts";
import type { DeviceShare } from "./desktop.ts";

/** The stages of switching device sharing on, in order. */
export type Stage = "setup" | "connect" | "test";
export const STAGE_TEXT: Record<Stage, string> = {
  setup: "Setting up the Device bridge on the agentbox…",
  connect: "Connecting this computer…",
  test: "Testing the connection…",
};
export const STAGE_NAME: Record<Stage, string> = { setup: "Setting up on the agentbox", connect: "Connecting this computer", test: "Testing the connection" };

export type TestResult = { ok: boolean; steps: { name: string; ok: boolean; detail: string }[] };
export type FlowDeps = {
  /** POST /api/bench/enable: connects the Device bridge integration on the agentbox when it isn't yet. */
  enable(): Promise<unknown>;
  /** The desktop app's devices.set. */
  share(on: boolean): Promise<DeviceShare>;
  /** Resolves when the app's bridge is connected; rejects when it can't be. */
  waitConnected(first: DeviceShare): Promise<void>;
  /** POST /api/bench/test */
  test(): Promise<TestResult>;
};
export type FlowResult =
  | { ok: true; test: TestResult }
  | { ok: false; stage: Stage; message: string; test?: TestResult }
  | { ok: "declined" }; // the owner said no in the app's consent prompt

const msg = (e: any) => ipcMessage(e);

/** Set up → connect → test, reporting each stage as it starts. A failure names the stage it happened in. */
export async function runDeviceFlow(deps: FlowDeps, onStage: (s: Stage) => void, restart = false): Promise<FlowResult> {
  let stage: Stage = "setup";
  try {
    onStage(stage);
    await deps.enable();
    stage = "connect"; onStage(stage);
    if (restart) await deps.share(false);
    const first = await deps.share(true);
    if (first.state === "off") return { ok: "declined" };
    await deps.waitConnected(first);
    stage = "test"; onStage(stage);
    const test = await deps.test();
    if (!test.ok) {
      const bad = test.steps.filter((s) => !s.ok).map((s) => `${s.name}: ${s.detail}`).join("; ");
      return { ok: false, stage, message: bad || "The connectivity test failed.", test };
    }
    return { ok: true, test };
  } catch (e: any) {
    const m = msg(e);
    return { ok: false, stage, message: explain(m)?.text ?? m };
  }
}
