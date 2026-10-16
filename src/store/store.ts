import type { Tokens } from "../costs/price.ts";
import type { ErrorKind } from "../runtimes/runtime.ts";
import type { PaneRegistry } from "./panes.ts";

export type RunStatus =
  | "pending"
  | "running"
  | "done"
  | "error"
  | "stopped"
  | "timeout"
  | "never_started";

export type { ErrorKind, Tokens };

export type Run = {
  id: string;
  role: string;
  requested_tier: string;
  label: string;
  tags: Record<string, string>;
  brief_path: string;
  checkout: string;
  cwd: string;
  timeout_s: number;
  deadline_at: number;
  created_at: number;
  status: RunStatus;
  parent_run_id?: string;
  concluded_at?: number;
  /** JSON; later tasks narrow this to their Report type. */
  report?: unknown;
};

export type Attempt = {
  run_id: string;
  n: number;
  tier: string;
  runtime: string;
  model: string;
  argv: string[];
  env: Record<string, string>;
  mux: string;
  pane_ref?: unknown;
  /** Unset while the attempt is recorded but not yet hosted. */
  launched_at?: number;
  pid?: number;
  pgid?: number;
  pid_start?: number;
  started_at?: number;
  ended_at?: number;
  exit_code?: number;
  stop_requested_at?: number;
  stop_reason?: string;
  session_id?: string;
  error_kind?: ErrorKind;
  fallback_reason?: string;
  tokens?: Tokens;
  cost_usd?: number;
  log_path: string;
};

export interface Store {
  /** Runs fn inside BEGIN IMMEDIATE; nested calls join the outer transaction. */
  tx<T>(fn: () => T): T;
  insertRun(r: Run): void;
  getRun(id: string): Run | undefined;
  listRuns(f: { active?: boolean; since?: number; tags?: Record<string, string> }): Run[];
  insertAttempt(a: Attempt): void;
  getAttempt(run: string, n: number): Attempt | undefined;
  attempts(run: string): Attempt[];
  /** Compare-and-set. An `undefined` field in `where` means IS NULL. */
  casAttempt(run: string, n: number, where: Partial<Attempt>, set: Partial<Attempt>): boolean;
  casRun(id: string, where: Partial<Run>, set: Partial<Run>): boolean;
  muxState: {
    get(mux: string, key: string): string | undefined;
    set(mux: string, key: string, value: string): void;
  };
  panes: PaneRegistry;
  /** Internal persistence operations used by PaneRegistry. */
  paneRows(mux: string): { ref: unknown | null; screen: string; run_id: string; n: number; claimed_at: number }[];
  putPane(row: { mux: string; ref: unknown; screen: string; run_id: string; n: number; claimed_at: number }): void;
  deletePane(mux: string, ref: unknown): void;
  reservePane(row: { mux: string; screen: string; run_id: string; n: number; claimed_at: number }): void;
  completePane(mux: string, runId: string, n: number, ref: unknown, claimedAt: number): void;
  deletePaneReservation(mux: string, runId: string, n: number): void;
  close(): void;
}
