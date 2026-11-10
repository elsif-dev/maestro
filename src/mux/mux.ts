/** The multiplexer could not be reached or timed out. Never read as "gone". */
export class MuxUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MuxUnavailable";
  }
}

export class ControllerReplacementAborted extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControllerReplacementAborted";
  }
}

import type { Runtime } from "../config/schema.ts";

export type AgentEvent = { source: Runtime; event: string };
export type Notice = { title: string; body: string; level: "info" | "warning" | "error" };
export type Capability = "agent" | "notify" | "worktree";
export type MuxName =
  | "none"
  | "cmux"
  | "herdr";

export type ControllerState = { state: "live"; ref: unknown } | { state: "absent" } | { state: "unknown" };
export type ControllerAgentState = "idle" | "working" | "blocked" | "unknown";
export type PaneProcessInfo = { pid: number; procStart?: string; agentSessionId?: string };

export type HostOpts = {
  runId: string;
  n: number;
  /** The runner's argv: `<self…> _run <run>/<n>`. */
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** `<role>@<tier>: <label>`. */
  label: string;
  workspace?: unknown;
  /** Dedicated tab for a hosted queue driver. */
  screen?: string;
  /** Queue reuse needs a process identity check; unknown must not authorize reuse. */
  priorGone?: (claim: { runId: string; n: number; pid?: number; pidStart?: number }) => Promise<boolean | "unknown">;
};

/** Hosts runners. It never decides run state: the store does. */
export interface Multiplexer {
  name: MuxName;
  /** What this multiplexer instance supports beyond the required methods, e.g. `"agent"` when `agentEvent` is implemented. */
  capabilities: Set<Capability>;
  /** Starts the runner; resolves to a JSON-serialisable pane ref stored on the attempt. */
  host(o: HostOpts): Promise<unknown>;
  /** False only when the pane is definitely gone; throws MuxUnavailable when it cannot tell. */
  alive(ref: unknown): Promise<boolean>;
  close(ref: unknown): Promise<"closed" | "gone">;
  /** Errors are swallowed. */
  label(ref: unknown, text: string): Promise<void>;
  /** Emits a native runtime event to the multiplexer. Errors are swallowed. */
  agentEvent?(ref: unknown, e: AgentEvent): Promise<void>;
  /** Creates a user notification. Errors are swallowed. */
  notify?(ref: unknown, n: Notice): Promise<void>;
  openWorktree?(o: { path: string; label: string; mainCheckout: string }): Promise<unknown>;
  openWorkspace?(o: { cwd: string; label: string }): Promise<unknown>;
  findController?(o: { cwd: string; label: string }): Promise<ControllerState>;
  findTab?(o: { cwd: string; label: string; workspace?: unknown }): Promise<unknown | undefined>;
  findWorkspaceForCwd?(cwd: string): Promise<{ session: string | null; workspace: string } | undefined>;
  openTab?(o: { cwd: string; label: string; command: string; env: Record<string, string>; workspace?: unknown }): Promise<unknown>;
  /** Starts an interactive controller and returns its pane ref; errors are reported to the caller. */
  startController?(ref: unknown, o: { cwd: string; argv: string[]; env: Record<string, string>; label?: string }): Promise<unknown>;
  controllerState?(ref: unknown): Promise<ControllerAgentState>;
  paneProcessInfo?(ref: unknown): Promise<PaneProcessInfo | undefined>;
  replaceController?(ref: unknown, o: { cwd: string; sessionId: string; env: Record<string, string>; beforeExit?: () => Promise<string | undefined> }): Promise<{ pane: unknown }>;
  closeWorktree?(ref: unknown): Promise<"closed" | "gone">;
}
