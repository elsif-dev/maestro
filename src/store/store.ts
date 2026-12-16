import type { Tokens } from "../costs/price.ts";
import type { ErrorKind } from "../runtimes/runtime.ts";
import type { PaneRegistry } from "./panes.ts";
import type { WorktreeState } from "../worktree/state.ts";
import type { BudgetSnapshot } from "../budget/source.ts";
import type { FinalStatus } from "../dispatch/report.ts";
import type { LoadVerdict } from "../lease/load-verdict.ts";
import type { Cohort, CommandSampleKind, ThroughputWindow } from "../lease/throughput-types.ts";
import type { ClassifiedQa, QaClass } from "../queue/boundaries.ts";
import type { FeatureAudit } from "../feature/gate-audit-events.ts";

export type { Cohort, CommandSampleKind };
export type CohortHistorySample = { endedAt: number; cohort: Cohort };
export type TerminalIdentityRun = { runId: string; cohort: Cohort; createdAt: number; concludedAt: number; status: FinalStatus;
  leaseWaitMs: number; loadAttributable: boolean | null; loadReason: string | null };
export type CohortHistory = { asOf: number; windowStart: number; samples: CohortHistorySample[];
  terminalRuns: TerminalIdentityRun[]; taggedFailures: TerminalIdentityRun[] };

export type RunStatus =
  | "pending"
  | "running"
  | "waiting_lease"
  | "input_required"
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
  controller?: string;
  cwd: string;
  timeout_s: number;
  deadline_at?: number;
  lease_wait_ms?: number;
  lease_deadline_remaining_ms?: number | null;
  lease_wait_started_at?: number | null;
  lease_pause_accounted_until?: number | null;
  lease_pause_attempt_n?: number | null;
  lease_wait_until?: number | null;
  lease_priority?: number;
  created_at: number;
  status: RunStatus;
  cohort?: Cohort;
  cohort_identity?: string | null;
  had_host_prefix?: boolean;
  prefix_identities?: string | null;
  parent_run_id?: string;
  concluded_at?: number;
  /** JSON; later tasks narrow this to their Report type. */
  report?: unknown;
  tier_reason?: string;
  worktree?: WorktreeState;
  task_tree?: string;
};

export type TaskState = "open" | "in_progress" | "done" | "failed" | "cancelled";
export type TaskTree = { id: string; title: string; worktree?: string; issue_ref?: string; created_at: number; closed_at?: number };
export type Task = { id: string; tree_id: string; parent_id?: string; title: string; body?: string; body_path?: string;
  state: TaskState; assignee?: string; created_by: string; note?: string; note_by?: string; position: number;
  created_at: number; updated_at: number };
export type TaskDep = { task_id: string; depends_on: string };
export type TaskEventKind = "created" | "claimed" | "state" | "note" | "edited" | "released" | "rebound" | "tree_closed";
export type TaskEvent = { seq: number; tree_id: string; task_id?: string; run_id?: string; actor: string; kind: TaskEventKind;
  from_state?: TaskState; to_state?: TaskState; note?: string; at: number };
type TaskSet<T> = { [K in keyof T]?: T[K] | (undefined extends T[K] ? null : never) };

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
  load_threshold?: number;
  failure_at?: number;
  failure_load1?: number;
  failure_threshold?: number;
  failure_reading_valid?: boolean;
  load_attributable?: boolean;
  load_reason?: LoadVerdict["reason"];
  load_matching_reading?: string;
  session_id?: string;
  error_kind?: ErrorKind;
  fallback_reason?: string;
  tokens?: Tokens;
  cost_usd?: number;
  log_path: string;
  tree?: string;
  head?: string;
};

export type MessageKind = "question" | "answer" | "note" | "fix-request" | "stop";
export type Message = {
  id: string; kind: MessageKind; run_scope: string; sender: string; recipient: string;
  reply_to?: string; body: string; body_path?: string; deadline_at?: number; created_at: number;
};
export type DeliveryState = "sent" | "delivered" | "answered" | "expired";
export type Delivery = { message_id: string; recipient: string; state: DeliveryState; delivered_at?: number; answered_by?: string; reminded_at?: number };
export type TokenRow = { hash: string; run_id: string; scopes: string[]; issued_at: number; revoked_at?: number; checkout?: string; kind?: string; scope?: string; session_id?: string; holder?: { pid: number; start: string; bootId: string } };
export type PortRow = { branch: string; service: string; port: number };
export type QueueState = "queued" | "integrating" | "testing" | "reviewing" | "merging" | "awaiting_human_merge" | "merged" | "bounced" | "failed" | "dequeued";
export type QueueEntry = { id: number; pr: number; branch: string; worktree: string; report_to: string; enqueued_at: number; state: QueueState; tested_tree?: string; reason?: string; merge_sha?: string; updated_at: number };
export type MergeQueueBatchMember = { entry_id: number; position: number; expected_tree?: string; review_run_id?: string; removed_at?: number; head_sha?: string; source_sha?: string; pushed_sha?: string; merged_diff_id?: string; checks_pending_ms: number };
export type MergeQueueBatch = { id: number; state: string; base_tree: string; stack_worktree?: string; qa_class?: QaClass; tested_tree?: string; qa_run_id?: string; inconclusive_retries: number; resolve_cursor?: string; original_base_tree?: string; aborted_at?: number; removal_entry_id?: number; needs_retest?: number; claimed_at: number; closed_at?: number; duration_ms?: number; updated_at: number; members: MergeQueueBatchMember[] };
export type BatchIncidentState = "pending_comparison" | "confirmed_mismatch";
export type BatchIncident = {
  id: number; batchId: number; entryId: number; landedPr: number; mergeSha: string; expectedTree: string;
  actualTree: string | null; state: BatchIncidentState; drain: "stopped"; nextStep: string; detectedAt: number;
};
export type BatchQaPhase = "classify" | "confirm";
export type BatchQaState = "dispatched" | "classified" | "vanished";
export type BatchQa = {
  id: number;
  batchId: number;
  memberKey: string;
  baseTree: string;
  phase: BatchQaPhase;
  attempt: 1 | 2;
  state: BatchQaState;
  class?: QaClass;
  testedTree?: string;
  qaRunId?: string;
  failureCount?: number;
  failureNames?: string[];
  inconclusiveReason?: string;
  createdAt: number;
  updatedAt: number;
};
/** A new memo row. Omit `class` to insert `dispatched`; set `class` to insert `classified` (an F4 copy). */
export type BatchQaInsert = {
  batchId: number;
  memberKey: string;
  baseTree: string;
  phase: BatchQaPhase;
  attempt: 1 | 2;
  at: number;
  qaRunId?: string;
  class?: QaClass;
  testedTree?: string;
  failureCount?: number;
  failureNames?: string[];
  inconclusiveReason?: string;
};
/** Fields copied onto a `dispatched` memo when it becomes `classified`. */
export type BatchQaOutcome = {
  class: QaClass;
  testedTree?: string;
  qaRunId?: string;
  failureCount?: number;
  failureNames?: string[];
  inconclusiveReason?: string;
};
/** One `run_qa_results` row. `qa_result` is the canonical JSON string. */
export type RunQaResult = { run_id: string; qa_result: string; recorded_at: number };

/** Canonical `run_qa_results.qa_result` JSON. Key order is part of the conflict check. */
export function canonicalQaResult(qa: ClassifiedQa): string {
  if (qa.class === "inconclusive") return JSON.stringify({ class: qa.class, reason: qa.reason });
  return JSON.stringify({ class: qa.class, tests_run: qa.tests_run, failures: qa.failures, failure_names: qa.failure_names });
}
export type QueueLock = { session?: string; workspace?: string; heartbeat_at: number; generation?: number; state?: "legacy" | "launching" | "running"; driver_id?: string; driver_pid?: number; driver_start?: string; run_id?: string; pane_ref?: unknown; launch_at?: number; run_allowlist?: string[]; empty_seen_at?: number; stalled_reason?: string; stalled_at?: number; waiting_on?: string; waiting_since?: number };
export type SessionState = "kicked_off" | "finalizing" | "partial" | "finalized";
export type SessionMarker = { id: number; mainSha: string; startedAt: number; finishedAt?: number; state: SessionState; prepareSeq: number };
export type SessionPreparedWorktree = { path: string; branch: string; issue?: string; status: string; pane?: unknown };
export type SessionStepState = "started" | "done" | "failed";
export type SessionOutcome = { outcome: "safe" | "idle" | "timeout" | "unreachable"; status?: string };
export type SessionAuditCaptureState = "audit" | "none" | "resolution-failed";
export type SessionAuditCapture = {
  sessionId: number;
  prepareSeq: number;
  path: string;
  feature_key?: string;
  audit?: FeatureAudit;
  state: SessionAuditCaptureState;
  reason?: string;
};
export type ModelUsage = { runtime: string; tier: string; model: string; attempts: number; counted: number; tokens: number; rateLimitedAt?: number };
export type CommandSampleMethod = "linux-proc" | "darwin-ps";
export type CommandSample = {
  id: number;
  checkout: string;
  kind: CommandSampleKind;
  command: string;
  runId: string;
  attemptN: number;
  commandIndex: number;
  startedAt: number;
  endedAt: number;
  wallMs: number;
  cpuMs: number;
  cpuRatio: number;
  peakRssBytes: number;
  exitCode: number | null;
  exitSignal: string | null;
  method: CommandSampleMethod;
  cohort: Cohort;
};
export type CommandSampleInput = Omit<CommandSample, "id" | "cohort"> & {
  /** Pre-F8 and explicit-lease (#190) samples default to brokered, matching the migration default. */
  cohort?: Cohort;
};
export type BypassRuntime = "claude" | "codex" | "opencode" | "grok";
export type BypassOutcome = "denied" | "granted" | "passed" | "refused";
export type BypassEventInput = {
  at: number;
  runtime: BypassRuntime;
  outcome: BypassOutcome;
  checkout: string;
  command: string;
  runId?: string | null;
  sessionId?: number | null;
  toolUseId?: string | null;
};
export type BypassEventFilter = { since?: number; until?: number; checkout?: string; sessionId?: number };

export type UxAnnotationState = "queued" | "delivered" | "addressed";

export type UxAnnotationRow = {
  id: string;
  client_id: string;
  checkout: string;
  slug: string;
  seq: number;
  state: UxAnnotationState;
  payload: string;
  reply: string | null;
  created_at: number;
  delivered_at: number | null;
  addressed_at: number | null;
  reminded_at: number | null;
  updated_at: number;
  done: boolean;
  done_by: "agent" | "user" | null;
};

export type UxAnnotationInput = Omit<UxAnnotationRow, "seq" | "done" | "done_by"> & {
  done?: boolean;
  done_by?: "agent" | "user" | null;
};

export type GateEvent = {
  key: string; stage: string; path: string; version: number; type: string;
  unique_key: string; at: number; data: unknown; revision_hash?: string | null;
};
export type GateEventsReader = { forGate(featureKey: string, stage: string, docPath: string): GateEvent[] };
export type GateEvents = GateEventsReader & {
  appendOnce(event: GateEvent): GateEvent;
  claim(input: { key: string; stage: string; path: string; owner: string; now: number; lease_ms: number }): boolean;
  releaseClaim(input: { key: string; stage: string; path: string; owner: string }): void;
};

export class PortConflictError extends Error {
  port: number;
  constructor(port: number) {
    super(`port assignment conflicts at ${port}`);
    this.name = "PortConflictError";
    this.port = port;
  }
}

export interface Store {
  /** Runs fn inside BEGIN IMMEDIATE; nested calls join the outer transaction. */
  tx<T>(fn: () => T): T;
  gateEvents: GateEvents;
  insertRun(r: Run): void;
  getRun(id: string): Run | undefined;
  /** Inserts the canonical JSON, or returns the stored row when one already exists. A different JSON is left in place. */
  recordRunQaResult(runId: string, qa: ClassifiedQa, at: number): RunQaResult;
  readRunQaResult(runId: string): RunQaResult | undefined;
  listRuns(f: { active?: boolean; since?: number; tags?: Record<string, string> }): Run[];
  insertAttempt(a: Attempt): void;
  getAttempt(run: string, n: number): Attempt | undefined;
  attempts(run: string): Attempt[];
  /** Counts launched attempts per tier at or after the given timestamp. */
  tierUsage(since: number): Map<string, number>;
  /** Token load and attempt counts per runtime/tier/model at or after the given timestamp. */
  modelUsage(since: number): ModelUsage[];
  commandSamples: {
    append(sample: CommandSampleInput): CommandSample;
    recent(checkout: string, kind: CommandSampleKind, normalizedCommand: string, limit?: number): CommandSample[];
    medianWall(checkout: string, kind: CommandSampleKind, normalizedCommand: string): number | undefined;
  };
  bypassEvents: {
    append(event: BypassEventInput): void;
    counts(filter: BypassEventFilter): Record<BypassOutcome, number>;
  };
  cohorts: {
    /** Picks the decision identity (first underfilled in `commands` order), advances/resets its cursor, and sets the run cohort. Call inside the run-creation transaction. */
    selectAndInsertRun(run: Run, commands: { kind: CommandSampleKind; command: string }[], asOf: number): void;
    /** Complete samples and terminal runs for an identity in the inclusive 14-day window ending at asOf. */
    history(identity: { checkout: string; kind: CommandSampleKind; command: string }, asOf: number): CohortHistory;
  };
  throughput: {
    /** Read-only rows for the closed window [start, end]. `runs` are prefix members.
     * `leaseWaitRuns` includes no-prefix runs whose wait overlaps that window. */
    load(window: { start: number; end: number }): ThroughputWindow;
  };
  budget: {
    snapshots(): BudgetSnapshot[];
    setSnapshot(s: BudgetSnapshot): void;
    overrides(): Map<string, number>;
    setOverride(runtime: string, weight: number, at: number): void;
    clearOverride(runtime: string): void;
    recentPicks(runtimes: string[], limit: number): string[];
    /** The runtime's concluded attempts across all runs, newest first, capped at `limit`. */
    concludedAttempts(runtime: string, limit: number): Attempt[];
  };
  /** Compare-and-set. An `undefined` field in `where` means IS NULL. */
  casAttempt(run: string, n: number, where: Partial<Attempt>, set: Partial<Attempt>): boolean;
  casRun(id: string, where: Partial<Run>, set: Partial<Run>): boolean;
  muxState: {
    get(mux: string, key: string): string | undefined;
    set(mux: string, key: string, value: string): void;
    delete(mux: string, key: string): void;
  };
  ports: {
    list(branch?: string): PortRow[];
    insert(rows: PortRow[], at: number): void;
    release(branch: string): void;
  };
  tasks: {
    insertTree(t: TaskTree): void;
    getTree(id: string): TaskTree | undefined;
    listTrees(f: { open?: boolean }): TaskTree[];
    casTree(id: string, where: Partial<TaskTree>, set: TaskSet<TaskTree>): boolean;
    insert(t: Task): void;
    get(id: string): Task | undefined;
    list(treeId: string): Task[];
    cas(id: string, where: Partial<Task>, set: TaskSet<Task>): boolean;
    deps(treeId: string): TaskDep[];
    setDeps(taskId: string, dependsOn: string[]): void;
    appendEvent(e: Omit<TaskEvent, "seq">): number;
    events(f: { treeIds: string[]; afterSeq: number }): TaskEvent[];
    cursor(consumer: string): number;
    setCursor(consumer: string, seq: number): void;
  };
  mergeQueue: {
    insert(e: Omit<QueueEntry, "id">): QueueEntry;
    get(id: number): QueueEntry | undefined;
    /** The non-terminal entry for pr, if any. */
    open(pr: number): QueueEntry | undefined;
    latest(pr: number): QueueEntry | undefined;
    /** ORDER BY enqueued_at, id; non-terminal only unless f.all. */
    list(f: { all?: boolean }): QueueEntry[];
    cas(id: number, where: Partial<QueueEntry>, set: Partial<Omit<QueueEntry, "tested_tree" | "reason" | "merge_sha">> & {
      tested_tree?: string | null; reason?: string | null; merge_sha?: string | null;
    }): boolean;
    batches: {
      open(input: { base_tree: string; entry_ids: readonly number[]; at: number; stack_worktree?: string }): MergeQueueBatch;
      readOpen(selector: { id: number } | { entry_id: number }): MergeQueueBatch | undefined;
      listOpen(): MergeQueueBatch[];
      claimedMemberCount(id: number): number;
      /** True when an open batch of at least two members stores `runId` as its qa, a member review (removed members included), or a memo qa. A depth-1 batch, a closed batch, and an unknown id are false. No write. */
      childRecorded(runId: string): boolean;
      setStack(id: number, set: { stack_worktree: string; base_tree: string; updated_at: number }): boolean;
      setExpectedTrees(id: number, trees: readonly { entry_id: number; expected_tree: string }[], at: number): boolean;
      attachQaRun(id: number, trees: readonly { entry_id: number; expected_tree: string }[], runId: string, at: number): boolean;
      attachReviewRun(id: number, entryId: number, runId: string, at: number): boolean;
      /** Sets `review_run_id` to `toRunId` only when the batch is open, the member is unremoved, and the current id equals `fromRunId`. */
      replaceReviewRun(id: number, entryId: number, fromRunId: string, toRunId: string, at: number): boolean;
      removeMember(id: number, entryId: number, at: number): boolean;
      closeEmpty(id: number, at: number): boolean;
      recordQa(id: number, set: { qa_class: QaClass; tested_tree?: string | null; qa_run_id?: string | null; updated_at: number; inconclusive_retries?: number; previousQaRunId?: string }): boolean;
      replaceBaseAndExpectedTrees(id: number, previousBase: string, newBase: string, survivors: readonly { entry_id: number; expected_tree: string }[], at: number): boolean;
      closeTerminal(id: number, at: number): boolean;
      /** Deletes this batch's `merge_queue_batch_qa` rows only. */
      deleteQaMemos(batchId: number): void;
      /** Open batch only. Clears qa state, sets `removal_entry_id`, sets `needs_retest` to 0. Returns false with no write when the batch is not open. */
      invalidateRemovedStack(id: number, entryId: number, at: number): boolean;
      /** Sets `merged_diff_id` only when the open batch's unremoved member has that column null and `diffId` is non-empty. */
      recordMergedDiffIfAbsent(id: number, entryId: number, diffId: string, at: number): boolean;
      /** Sets `review_run_id` to null only when it still equals `expectedRunId`. */
      clearReviewRun(id: number, entryId: number, expectedRunId: string, at: number): boolean;
      /** The post-restack commit: new base, survivor trees and diff ids, clears voided review runs, and sets or leaves `needs_retest`/`removal_entry_id` per `needsRetest`. */
      commitRestack(id: number, previousBase: string, newBase: string, survivors: readonly { entry_id: number; expected_tree: string; merged_diff_id: string }[], clearReviewEntryIds: readonly number[], at: number, needsRetest: boolean): boolean;
      /** The post-apply close: same checks as `closeTerminal`, plus clears `removal_entry_id` and `needs_retest`. */
      closeAfterRemoval(id: number, at: number): boolean;
      /** Closes an open batch whose unremoved members are all merged, failed, bounced or dequeued. Clears a `bisect:` cursor, `removal_entry_id` and `needs_retest`. */
      closeSettled(id: number, at: number): boolean;
      recordIncident(input: { batchId: number; entryId: number; landedPr: number; mergeSha: string; expectedTree: string; actualTree: string | null; state: BatchIncidentState; drain: "stopped"; nextStep: string; at: number }): boolean;
      latestUnresolvedIncident(): BatchIncident | undefined;
      /** Newest incident row for this batch. No state filter, same as `latestUnresolvedIncident`. Undefined when this batch has none. */
      incidentFor(batchId: number): BatchIncident | undefined;
      /**
       * Settles this batch's `pending_comparison` row inside the reentrant batch transaction.
       * `matched` deletes it. `mismatched` sets `confirmed_mismatch` and `actual_tree` in one update.
       * An empty `actualTree`, a confirmed row, or a missing row returns false and writes nothing. `at` is not stored; `detected_at` stays.
       */
      settlePendingComparison(batchId: number, action: { kind: "matched"; at: number } | { kind: "mismatched"; actualTree: string; at: number }): boolean;
      setResolveCursor(id: number, cursor: string | null, at: number): boolean;
      /** Compare-and-set the open batch resolver cursor, including a null cursor. */
      casResolveCursor(id: number, from: string | null, to: string | null, at: number): boolean;
      recordHead(id: number, entryId: number, headSha: string, at: number): boolean;
      headOf(id: number, entryId: number): string | undefined;
      pushedShaOf(id: number, entryId: number): string | undefined;
      recordSourceSha(id: number, entryId: number, sourceSha: string, at: number): boolean;
      sourceShaOf(id: number, entryId: number): string | undefined;
      forEntry(entryId: number): number | undefined;
      /** Sets `original_base_tree` on an open batch whose column is null, when `tree` is non-empty and no member is `merged`. */
      recordOriginalBaseIfAbsent(id: number, tree: string, at: number): boolean;
      /** Sets `aborted_at` on every open batch that does not already have it. Returns how many rows changed. */
      abortOpen(at: number): number;
      /** Clears `aborted_at` on every open batch (an operator resume). Returns how many rows changed. */
      clearAborted(at: number): number;
      /** Nulls `head_sha` and `pushed_sha`, and resets `checks_pending_ms` to 0, for an unremoved subset. An empty list, a duplicate, an unknown id, or a removed member writes nothing. */
      clearHeads(id: number, entryIds: readonly number[], at: number): boolean;
      /** Adds `ms` to the unremoved open-batch member's accumulated checks-pending poll time. `ms` must be positive. */
      addChecksPendingMs(id: number, entryId: number, ms: number, at: number): boolean;
      /** Resets `checks_pending_ms` to 0 on an unremoved open-batch member (checks went green, or its head changed). */
      resetChecksPendingMs(id: number, entryId: number, at: number): boolean;
      /** Compare-and-set `base_tree` on an open batch. Updates only `base_tree` and `updated_at`. */
      advanceBase(batchId: number, fromBase: string, toBase: string, at: number): boolean;
      /** Inserts one memo row. Returns false when the unique key is already stored. */
      insertQa(row: BatchQaInsert): boolean;
      attachQaMemoRun(batchId: number, memberKey: string, baseTree: string, phase: BatchQaPhase, attempt: 1 | 2, runId: string, at: number): boolean;
      qaFor(batchId: number, memberKey: string, baseTree: string, phase: BatchQaPhase): BatchQa[];
      /** Every memo row for this batch, open or closed, ordered by id. No state filter. */
      listQa(batchId: number): BatchQa[];
      /** True when a classify memo for this member list carries this F4 run id, on any base. */
      hasClassifyRow(batchId: number, memberKey: string, qaRunId: string | null | undefined): boolean;
      /** Moves one `dispatched` row to `classified`. A second call returns false and writes nothing. */
      classifyQa(batchId: number, memberKey: string, baseTree: string, phase: BatchQaPhase, attempt: 1 | 2, outcome: BatchQaOutcome, at: number): boolean;
      /** Moves one `dispatched` row to `vanished` with class `inconclusive` and reason `timeout`. */
      vanishQa(batchId: number, memberKey: string, baseTree: string, phase: BatchQaPhase, attempt: 1 | 2, at: number): boolean;
      /** Newest closed classed `duration_ms` values, length at most `cap`. Does not prune. */
      recentDurations(cap: number): number[];
    };
    lock(): QueueLock | undefined;
    setLock(l: QueueLock): void;
    clearLock(): void;
  };
  sessionLock: {
    acquire(owner: string, now: number, leaseMs: number): boolean;
    release(owner: string): void;
  };
  session: {
    start(marker: { mainSha: string; startedAt: number }): number;
    get(id: number): SessionMarker | undefined;
    latest(): SessionMarker | undefined;
    setState(id: number, state: SessionState, finishedAt?: number): void;
    storePrepare(id: number, worktrees: SessionPreparedWorktree[]): number;
    getPrepare(id: number, seq: number): SessionPreparedWorktree[];
    setOutcome(id: number, path: string, outcome: SessionOutcome, at: number): void;
    outcomes(id: number): Record<string, SessionOutcome>;
    stepState(id: number, step: string, key: string): SessionStepState | undefined;
    stepStarted(id: number, step: string, key: string, at: number): void;
    stepDone(id: number, step: string, key: string, at: number): void;
    stepFailed(id: number, step: string, key: string, at: number, reason: string): void;
    capture(row: SessionAuditCapture): void;
    captures(sessionId: number, prepareSeq: number): SessionAuditCapture[];
  };
  uxAnnotations: {
    insert(r: UxAnnotationInput): UxAnnotationRow;
    byClientId(clientId: string): UxAnnotationRow | undefined;
    get(id: string): UxAnnotationRow | undefined;
    list(f: { checkout: string; slug?: string; states?: UxAnnotationState[]; updatedAfter?: number }): UxAnnotationRow[];
    cas(id: string, fromStates: UxAnnotationState[], set: Partial<UxAnnotationRow>): boolean;
    stampReminded(checkout: string, at: number): number;
  };
  panes: PaneRegistry;
  /** Internal persistence operations used by PaneRegistry. */
  paneRows(mux: string): { ref: unknown | null; screen: string; run_id: string; n: number; claimed_at: number }[];
  putPane(row: { mux: string; ref: unknown; screen: string; run_id: string; n: number; claimed_at: number }): void;
  deletePane(mux: string, ref: unknown): void;
  reservePane(row: { mux: string; screen: string; run_id: string; n: number; claimed_at: number }): void;
  completePane(mux: string, runId: string, n: number, ref: unknown, claimedAt: number): void;
  deletePaneReservation(mux: string, runId: string, n: number): void;
  insertMessage(m: Message, recipients: string[]): void;
  getMessage(id: string): Message | undefined;
  deliveries(f: { recipient?: string; run_scope?: string; kind?: MessageKind; states?: DeliveryState[] }): Array<Delivery & { message: Message }>;
  casDelivery(messageId: string, recipient: string, fromStates: DeliveryState[], set: Partial<Delivery>): boolean;
  insertToken(t: TokenRow): void;
  findToken(hash: string): TokenRow | undefined;
  updateTokenIdentity(hash: string, patch: Pick<TokenRow, "session_id" | "holder">): void;
  revokeTokens(runId: string, at: number): void;
  dataVersion(): number;
  /** Migration ids recorded in schema_migrations that this build doesn't know about, likely applied by another branch's build against the shared database. */
  readonly unknownMigrations: string[];
  close(): void;
}
