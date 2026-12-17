import type { MergeResult } from "../pr/merge.ts";
import type { Gate, GateName } from "../pr/gates.ts";
import type { MergeQueueBatch, QueueEntry, Store } from "../store/store.ts";
import type { MergedDiffPort } from "./merged-diff.ts";
import type { Check } from "../pr/checks.ts";

export type { MergeResult, Gate, GateName };

export type QaClass = "green" | "real_red" | "inconclusive";
export type QaErrorKind = "dispatch" | "lease" | "sandbox" | "timeout";
export type InconclusiveReason = "missing_totals" | "invalid_totals" | "name_count" | QaErrorKind;

export type QaInput = {
  tests_run?: unknown;
  failures?: unknown;
  failure_names?: unknown;
  error?: unknown;
  prose?: unknown;
  class?: unknown;
  result?: unknown;
};

export type ClassifiedQa =
  | { class: "green"; tests_run: number; failures: 0; failure_names: string[] }
  | { class: "real_red"; tests_run: number; failures: number; failure_names: string[] }
  | { class: "inconclusive"; reason: InconclusiveReason };

const qaErrors: QaErrorKind[] = ["dispatch", "lease", "sandbox", "timeout"];
const isTotal = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Workers on strict tool schemas send `null` for keys that do not apply; `null` means absent (#329). */
const absentNulls = (input: QaInput): QaInput =>
  Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null && value !== undefined)) as QaInput;

export function classifyQa(raw: QaInput): ClassifiedQa {
  const input = absentNulls(raw);
  if (qaErrors.includes(input.error as QaErrorKind)) return { class: "inconclusive", reason: input.error as QaErrorKind };
  if (input.error !== undefined) return { class: "inconclusive", reason: "invalid_totals" };
  if (input.tests_run === undefined || input.failures === undefined) return { class: "inconclusive", reason: "missing_totals" };
  if (!isTotal(input.tests_run) || !isTotal(input.failures) || (input.failure_names !== undefined && (!Array.isArray(input.failure_names) || !input.failure_names.every(name => typeof name === "string")))) {
    return { class: "inconclusive", reason: "invalid_totals" };
  }
  const names = input.failure_names as string[] | undefined;
  if (input.failures === 0) return { class: "green", tests_run: input.tests_run, failures: 0, failure_names: names ?? [] };
  if (names?.length === input.failures && names.every(name => name.length > 0)) {
    return { class: "real_red", tests_run: input.tests_run, failures: input.failures, failure_names: names };
  }
  return { class: "inconclusive", reason: "name_count" };
}

export type ScriptedMerge = {
  result: Omit<MergeResult, "gates"> & { gates: Array<Gate & { error?: { op: "read" | "merge"; detail: string } }> };
  tree?: string;
  ci_wait_ms?: number;
};
export type ConflictClass = "clean" | "trivial" | "non_trivial";
export type ConflictFixture = { class: ConflictClass; paths: string[] };
export type TreeRef = { commit: string; tree: string };

export type StackApplyResult =
  | { class: "clean"; paths: []; tree: string }
  | { class: "trivial"; paths: string[]; tree: string }
  | { class: "non_trivial"; paths: string[]; tree?: never };

export interface StackBoundary<Entry = { id: number; branch: string; worktree: string }> {
  mainTree(): string;
  prepareStack(batchId: number, path: string, baseTree: string): void;
  ownerDirty(entry: Entry): { dirty: boolean; paths: string[] };
  apply(entry: Entry, stackPath: string): StackApplyResult;
  resetStack(batchId: number, path: string, baseTree: string): void;
  reprepareStack?(batchId: number, path: string, baseTree: string): void;
  preparedBaseCommit?(batchId: number): string;
  checkoutTree(batchId: number, path: string, tree: string): void;
  removeStack(batchId: number, path: string): void;
}

export type BatchMergeResult =
  | { kind: "closed" }
  | { kind: "handoff"; reason: "not_green" | "precondition" | "gate_refused" | "external_move" | "read_error" | "checks_pending" }
  | { kind: "stop"; reason: "pending_comparison" | "confirmed_mismatch" | "uncertain_merge" | "awaiting_human_merge" };

export type MergeStackResult =
  | { kind: "merged" }
  | { kind: "closed" }
  | { kind: "handoff"; reason: "precondition" | "external_move" | "gate_refused" | "read_error" | "checks_pending" }
  | { kind: "stop"; reason: "confirmed_mismatch" | "pending_comparison" | "uncertain_merge" | "awaiting_human_merge" };

export interface MergeBoundary {
  prMerge(member: QueueEntry): Promise<MergeResult>;
  mainTree(): string;
  /** Refresh `origin/<mainRef>` before a local `mainTree` read. Absent in no-network tests. */
  refreshMain?(): Promise<void>;
}

export type CreateMergeBoundary = (deps: {
  repo: string;
  mainRef: string;
  env: Record<string, string>;
  prMerge(member: QueueEntry): Promise<MergeResult>;
}) => MergeBoundary;

export interface BatchMergeDeps {
  store: Store;
  clock: { now(): number };
  approvalOf(member: QueueEntry): boolean;
  stack: StackBoundary<QueueEntry & { sourceSha?: string }>;
  diff: MergedDiffPort;
  checkoutRoot: string;
  lockIdentity: { run_id: string; generation: number };
  headManifest: HeadManifest;
  // Injection seam for Task 5's restackSurvivors in no-network batch tests.
  // The daemon path returns a promise: it refreshes origin/<mainRef> before the sync restack compare.
  restackSurvivors?: (
    batchId: number,
    newBaseTree: string,
  ) => { expectedTrees: { entry_id: number; expected_tree: string }[] }
    | Promise<{ expectedTrees: { entry_id: number; expected_tree: string }[] }>;
  memberChecks?: (entry: QueueEntry) => Promise<readonly Check[]>;
  checkPoll?: {
    boundMs?: number;
    intervalMs?: number;
    deadlineAt?: number;
    appearMs?: number;
    sleep?: (ms: number) => Promise<void>;
    /**
     * Called before each checks read with the PR being polled and when the poll started, then
     * with `undefined` once the poll ends. The driver uses it to refresh its heartbeat and say
     * what it waits on (#413).
     */
    onWait?: (wait: { pr: number; since: number } | undefined) => void;
  };
}

export interface HeadManifest {
  pushAndRecord(batch: MergeQueueBatch, member: QueueEntry, survivorIndex: number, stackPath: string, baseCommit: string, env: Record<string, string>, expectedTree?: string): Promise<void>;
  validateHead(batch: MergeQueueBatch, member: QueueEntry, expectedTree?: string): void | Promise<void>;
  headOf(entryId: number): { sha: string; tree: string } | undefined;
}

export type CreateHeadManifest = (deps: {
  store: Store;
  stack: StackBoundary<QueueEntry & { sourceSha?: string }>;
  repo: string;
  remoteHead(pr: number): Promise<string>;
  clock: { now(): number };
  env: Record<string, string>;
}) => HeadManifest;

export type WorkerBatchSeams = {
  headManifest?: HeadManifest;
  mergeBoundaries?: (batch: MergeQueueBatch) => MergeBoundary & BatchMergeDeps;
};

export function compareTrees(actual: TreeRef, expected: TreeRef): { match: boolean; actualTree: string; expectedTree: string } {
  return { match: actual.tree === expected.tree, actualTree: actual.tree, expectedTree: expected.tree };
}

export type DispatchRequest = {
  role: string;
  brief: string;
  cwd: string;
  leasePriority?: 0 | 1;
  test?: boolean;
  setup?: boolean;
  label?: string;
  tags?: Record<string, string>;
  tier?: string;
  timeout_min?: number;
};
export type DispatchCall = DispatchRequest & { run_id: string };
export type DispatchReturn = { run_id: string } | { run_id: string; status: "waiting_lease"; lease_position: number };
export type QaDispatchResult = ClassifiedQa & { duration_ms?: number; setup_duration_ms?: number; diff_paths?: string[] };
export type RunReport = { run_id: string; status: "done" | "stopped"; role: string; result: string; qa?: QaDispatchResult };
export type UnknownRunReport = { run_id: string; status: "error"; result: "unknown run" };
export type FakeWait = { reports: Array<RunReport | UnknownRunReport>; pending: string[]; questions: []; tasks: [] };
export type StopResult = { stopped: string[]; unknown: string[]; already_ended: string[]; alive: string[] };
