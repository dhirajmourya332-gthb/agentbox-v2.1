import { explain, ipcMessage } from "./deviceErrors.ts";
import type { DeviceShare } from "./desktop.ts";

/** The stages of switching device sharing on, in order. */
export type Stage = "setup" | "connect" | "test";
export const STAGE_TEXT: Record<Stage, string> = {
  setup: "Setting up the Device bridge on the agentbox…",
  connect: "Connecting…",
  test: "Testing the connection…",
};

export type TestResult = { ok: boolean; steps: { name: string; ok: boolean; detail: string }[] };
export type FlowDeps = {
  /** Is the Device bridge integration already connected on the agentbox (so "setting up" is skipped)? */
  isSetUp(): Promise<boolean>;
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

/**
 * Set up → connect → test, reporting each stage that runs. Stages before `from` are skipped (Try again
 * resumes at the failed one); "setting up" is also skipped when the integration is already connected.
 * A failure names the stage it happened in.
 */
export async function runDeviceFlow(deps: FlowDeps, onStage: (s: Stage) => void, from: Stage = "setup"): Promise<FlowResult> {
  let stage: Stage = from;
  try {
    if (from === "setup" && !(await deps.isSetUp().catch(() => false))) {
      onStage("setup");
      await deps.enable();
    }
    if (from !== "test") {
      stage = "connect"; onStage(stage);
      await deps.share(false); // a fresh start for the bridge (a no-op when it is off)
      const first = await deps.share(true);
      if (first.state === "off") return { ok: "declined" };
      await deps.waitConnected(first);
    }
    stage = "test"; onStage(stage);
    const test = await deps.test();
    if (!test.ok) {
      const bad = test.steps.find((s) => !s.ok);
      return { ok: false, stage, test, message: `Connected, but the connection test failed at ${bad ? `${bad.name}: ${bad.detail}` : "an unknown step"}` };
    }
    return { ok: true, test };
  } catch (e: any) {
    const m = ipcMessage(e);
    if (stage === "setup") return { ok: false, stage, message: `Couldn't set up the Device bridge on the agentbox: ${m}` };
    if (stage === "connect") return { ok: false, stage, message: explain(m)?.text ?? `Couldn't connect to the agentbox: ${m}` };
    return { ok: false, stage, message: `Connected, but the connection test couldn't run: ${m}` };
  }
}
