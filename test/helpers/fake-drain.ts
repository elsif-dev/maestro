import { compareTrees, classifyQa } from "../../src/queue/boundaries.ts";
import type { ConflictFixture, DispatchCall, DispatchRequest, DispatchReturn, FakeWait, QaDispatchResult, QaInput, ScriptedMerge, StopResult, TreeRef } from "../../src/queue/boundaries.ts";
import { openQueueFileStore } from "./fake-queue.ts";

export class FakeDrainError extends Error {
  readonly code: "unscripted" | "bad_priority" | "unknown_run" | "missing_tree" | "wrong_pr" | "missing_brief";
  constructor(code: FakeDrainError["code"]) { super(code); this.code = code; }
}

type QaScript = QaInput & { pending?: boolean; waiting_lease?: boolean; lease_position?: number; duration_ms?: number; setup_duration_ms?: number; diff_paths?: string[] };
type RestackDiff = { pr: number; before: string; after: string };
type MergeLog = { pr: number; merged: boolean; ci_wait_ms?: number; tree?: string };
type StackScript = { owner?: { dirty: boolean; paths: string[] }; apply?: { class: "clean" | "trivial" | "non_trivial"; paths: string[]; tree?: string }; error?: Error };
type ScriptedPull = { merged: boolean; state: "open" | "closed"; mergeSha: string | null } | "unavailable";
export type MergedDiffPort = { patchId(parentTree: string, resultTree: string): string };
export type MergedDiffPhase = { pr: number; before: { parent: string; result: string }; after: { parent: string; result: string } };

export function createFakeDrain() {
  const file = openQueueFileStore();
  const qaScripts: QaScript[] = [];
  const reviewerScripts: string[] = [];
  const mergeScripts: ScriptedMerge[] = [];
  const calls: DispatchCall[] = [];
  const reports = new Map<string, FakeWait["reports"][number]>();
  const held = new Map<string, { role: string; script: QaScript }>();
  const diffRows: RestackDiff[] = [];
  const merges: MergeLog[] = [];
  const stackCalls: Array<{ op: string; batchId?: number; path?: string; baseTree?: string; entryId?: number }> = [];
  const stackScripts: StackScript[] = [];
  let checkoutError: Error | undefined;
  const ownerPaths = new Map<number, string[]>();
  const combinedDiffScripts: Array<{ baseTree: string; tipTree: string; paths?: string[]; error?: Error }> = [];
  const launchFailures: Error[] = [];
  const launchAttempts: DispatchRequest[] = [];
  const mainReads = new Map<string, { tree?: string; error?: Error }>();
  const headPushes: Array<{ entryId: number; survivorIndex: number; sha: string; tree: string }> = [];
  const heads = new Map<number, { sha: string; tree: string }>();
  const ownerHeads = new Map<number, string>();
  const remoteHeads = new Map<number, string>();
  let nextId = 1;
  let currentMain: string | null = null;
  const pullScripts = new Map<number, ScriptedPull>();
  const pullThrows = new Set<number>();
  let stackRemoveError: Error | undefined;
  let lastVerifiedTree: string | null = null;
  let postMergeReadPending = false;

  const qaReport = (run_id: string, script: QaScript): FakeWait["reports"][number] => {
    const classified = classifyQa(script);
    const qa: QaDispatchResult = { ...classified };
    if (script.duration_ms !== undefined) qa.duration_ms = script.duration_ms;
    if (script.setup_duration_ms !== undefined) qa.setup_duration_ms = script.setup_duration_ms;
    if (script.diff_paths !== undefined) qa.diff_paths = [...script.diff_paths];
    return { run_id, role: "qa", status: "done", result: typeof script.result === "string" ? script.result : "", qa };
  };

  return {
    get store() { return file.store; },
    dbPath: file.dbPath,
    calls,
    launchAttempts,
    merges,
    headPushes,
    stackCalls,
    get currentMain() { return currentMain; },
    get lastVerifiedTree() { return lastVerifiedTree; },
    get externalMove() { return currentMain !== lastVerifiedTree; },
    get restackDiffs() { return diffRows.map(row => ({ ...row })); },
    close: () => { pullScripts.clear(); pullThrows.clear(); stackRemoveError = undefined; file.close(); },
    reopen: () => file.reopen(),
    scriptQa(input: QaScript) { qaScripts.push({ ...input, ...(Array.isArray(input.failure_names) ? { failure_names: [...input.failure_names] } : {}) }); },
    scriptReviewer(result: string) { reviewerScripts.push(result); },
    scriptLaunchFailure(error: Error) { launchFailures.push(error); },
    scriptCombinedDiff(input: { baseTree: string; tipTree: string; paths?: string[]; error?: Error }) { combinedDiffScripts.push({ ...input, paths: input.paths === undefined ? undefined : [...input.paths] }); },
    combinedDiffPaths(baseTree: string, tipTree: string) {
      const script = combinedDiffScripts.shift();
      if (!script || script.baseTree !== baseTree || script.tipTree !== tipTree) throw new FakeDrainError("missing_tree");
      if (script.error) throw script.error;
      if (!script.paths) throw new FakeDrainError("missing_tree");
      return [...script.paths];
    },
    scriptPrMerge(script: ScriptedMerge) { mergeScripts.push({ ...script, result: { ...script.result } }); },
    scriptMainTree(read: { phase: "pre" | "post"; afterMerges: number; tree?: string; error?: Error }) {
      mainReads.set(`${read.phase}:${read.afterMerges}`, { tree: read.tree, error: read.error });
    },
    scriptHeadPush(entryId: number, sha: string, tree: string, survivorIndex: number) {
      headPushes.push({ entryId, sha, tree, survivorIndex });
      heads.set(entryId, { sha, tree });
      ownerHeads.set(entryId, sha);
      remoteHeads.set(entryId, sha);
    },
    headOf(entryId: number) { return heads.get(entryId); },
    changeRecordedHead(entryId: number, sha: string) {
      const previous = heads.get(entryId);
      if (!previous) throw new FakeDrainError("unscripted");
      heads.set(entryId, { ...previous, sha });
    },
    ownerHeadOf(entryId: number) { return ownerHeads.get(entryId); },
    remoteHeadOf(entryId: number) { return remoteHeads.get(entryId); },
    moveOwnerHead(entryId: number, sha: string) { ownerHeads.set(entryId, sha); },
    moveRemoteHead(entryId: number, sha: string) { remoteHeads.set(entryId, sha); },
    dispatchCount(role: string) { return calls.filter(call => call.role === role).length; },
    dispatch(req: DispatchRequest): DispatchReturn {
      launchAttempts.push(req);
      const launchFailure = launchFailures.shift();
      if (launchFailure) throw launchFailure;
      if (typeof req.brief !== "string") throw new FakeDrainError("missing_brief");
      if (req.leasePriority !== undefined && req.leasePriority !== 0 && req.leasePriority !== 1) throw new FakeDrainError("bad_priority");
      const peek = req.role === "qa" ? qaScripts[0] : undefined;
      if (peek?.waiting_lease && (typeof peek.lease_position !== "number" || !Number.isFinite(peek.lease_position))) throw new FakeDrainError("bad_priority");
      const run_id = `fake-${nextId++}`;
      const call: DispatchCall = { run_id, role: req.role, brief: req.brief, cwd: req.cwd };
      if (req.leasePriority !== undefined) call.leasePriority = req.leasePriority;
      for (const key of ["test", "setup", "label", "tags", "tier", "timeout_min"] as const) if (key in req) Object.assign(call, { [key]: req[key] });
      calls.push(call);
      if (req.role === "qa") {
        const script = qaScripts.shift() ?? { error: "dispatch" };
        if (script.pending || script.waiting_lease) held.set(run_id, { role: req.role, script });
        else reports.set(run_id, qaReport(run_id, script));
        return script.waiting_lease ? { run_id, status: "waiting_lease", lease_position: script.lease_position! } : { run_id };
      }
      if (req.role === "reviewer") {
        const result = reviewerScripts.shift();
        if (result === undefined) throw new FakeDrainError("unscripted");
        reports.set(run_id, { run_id, role: "reviewer", status: "done", result });
      } else reports.set(run_id, { run_id, role: req.role, status: "done", result: "" });
      return { run_id };
    },
    complete(run_id: string) {
      const item = held.get(run_id);
      if (!item) throw new FakeDrainError("unknown_run");
      held.delete(run_id);
      reports.set(run_id, qaReport(run_id, item.script));
    },
    wait({ ids }: { ids: string[]; for?: number }): FakeWait {
      const found: FakeWait["reports"] = [];
      const pending: string[] = [];
      for (const run_id of ids) {
        const report = reports.get(run_id);
        if (report) found.push(report);
        else if (held.has(run_id)) pending.push(run_id);
        else found.push({ run_id, status: "error", result: "unknown run" });
      }
      return { reports: found, pending, questions: [], tasks: [] };
    },
    stop({ ids, reason }: { ids: string[]; reason?: string }): StopResult {
      const stopped: string[] = [], unknown: string[] = [], already_ended: string[] = [];
      for (const run_id of ids) {
        const item = held.get(run_id);
        if (item) {
          held.delete(run_id);
          const stopReason = reason === undefined ? "stop" : `stop: ${reason}`;
          const shown = stopReason.startsWith("stop: ") ? stopReason.slice(6) : stopReason;
          reports.set(run_id, { run_id, role: item.role, status: "stopped", result: `killed: ${shown}` });
          stopped.push(run_id);
        } else if (reports.has(run_id)) already_ended.push(run_id);
        else unknown.push(run_id);
      }
      return { stopped, unknown, already_ended, alive: [] };
    },
    leasePriorityOf(run_id: string) {
      const call = calls.find(item => item.run_id === run_id);
      if (!call) throw new FakeDrainError("unknown_run");
      return call.leasePriority;
    },
    prMerge(pr: number) {
      const script = mergeScripts[0];
      if (!script) throw new FakeDrainError("unscripted");
      if (script.result.pr !== pr) throw new FakeDrainError("wrong_pr");
      if (script.result.merged && (typeof script.tree !== "string" || script.tree.length === 0)) throw new FakeDrainError("missing_tree");
      mergeScripts.shift();
      const log: MergeLog = { pr, merged: script.result.merged };
      if (script.ci_wait_ms !== undefined) log.ci_wait_ms = script.ci_wait_ms;
      if (script.tree !== undefined) log.tree = script.tree;
      merges.push(log);
      if (script.result.merged) {
        currentMain = lastVerifiedTree = script.tree!;
        postMergeReadPending = true;
      }
      return script.result;
    },
    setMain(tree: string) { currentMain = tree; },
    moveMain(tree: string) { currentMain = tree; },
    compare(actual: TreeRef, expected: TreeRef) { return compareTrees(actual, expected); },
    scriptRestackDiff(diff: RestackDiff) {
      const idx = diffRows.findIndex(row => row.pr === diff.pr);
      if (idx < 0) diffRows.push({ ...diff }); else diffRows[idx] = { ...diff };
    },
    restackDiff(pr: number) {
      const row = diffRows.find(item => item.pr === pr);
      if (!row) throw new FakeDrainError("unscripted");
      return { ...row, changed: row.before !== row.after };
    },
    scriptCheckout(error?: Error) { checkoutError = error; },
    checkoutTree(batchId: number, path: string, baseTree: string) {
      stackCalls.push({ op: "checkout", batchId, path, baseTree });
      if (checkoutError) { const error = checkoutError; checkoutError = undefined; throw error; }
    },
    conflict(fixture: ConflictFixture) { return { class: fixture.class, paths: [...fixture.paths] }; },
    scriptOwnerDirty(entryId: number, paths: string[]) { ownerPaths.set(entryId, [...paths]); },
    scriptStack(script: StackScript) { stackScripts.push(script); },
    mainTree() {
      const phase = postMergeReadPending ? "post" : "pre";
      if (postMergeReadPending) postMergeReadPending = false;
      const read = mainReads.get(`${phase}:${merges.length}`);
      if (read?.error) throw read.error;
      return read?.tree ?? currentMain ?? "main-tree";
    },
    prepareStack(batchId: number, path: string, baseTree: string) { stackCalls.push({ op: "prepare", batchId, path, baseTree }); },
    ownerDirty(entry: { id: number }) { stackCalls.push({ op: "ownerDirty", entryId: entry.id }); return { dirty: (ownerPaths.get(entry.id)?.length ?? 0) > 0, paths: [...(ownerPaths.get(entry.id) ?? [])] }; },
    apply(entry: { id: number; pr?: number }, stackPath: string) {
      stackCalls.push({ op: "apply", entryId: entry.id, path: stackPath });
      const script = stackScripts.shift();
      if (script?.error) throw script.error;
      return script?.apply ?? { class: "clean" as const, paths: [], tree: `tree-${entry.id}` };
    },
    resetStack(batchId: number, path: string, baseTree: string) { stackCalls.push({ op: "reset", batchId, path, baseTree }); },
    removeStack(batchId: number, path: string) { stackCalls.push({ op: "remove", batchId, path }); },
    scriptPull(pr: number, result: ScriptedPull) { pullScripts.set(pr, result); },
    scriptPullThrow(pr: number) { pullThrows.add(pr); },
    pull(pr: number): Promise<ScriptedPull> {
      if (pullThrows.has(pr)) { pullThrows.delete(pr); return Promise.reject(new Error("scripted pull")); }
      return Promise.resolve(pullScripts.get(pr) ?? "unavailable");
    },
    scriptStackRemove(error?: Error) { stackRemoveError = error ?? new Error("scripted stack remove"); },
    removeClosedStack(batchId: number, path: string) {
      stackCalls.push({ op: "remove-closed", batchId, path });
      if (stackRemoveError) { const error = stackRemoveError; stackRemoveError = undefined; throw error; }
    },
  };
}

export function mergedDiffFromScripts(drain: ReturnType<typeof createFakeDrain>, phases: readonly MergedDiffPhase[]): MergedDiffPort {
  return {
    patchId(parentTree, resultTree) {
      const phase = phases.find(item => item.before.parent === parentTree && item.before.result === resultTree)
        ?? phases.find(item => item.after.parent === parentTree && item.after.result === resultTree);
      if (!phase) throw new FakeDrainError("unscripted");
      if (phase.before.parent === phase.after.parent && phase.before.result === phase.after.result) {
        const scripted = drain.restackDiff(phase.pr);
        if (scripted.before !== scripted.after) throw new FakeDrainError("unscripted");
        return scripted.before;
      }
      const isBefore = phase.before.parent === parentTree && phase.before.result === resultTree;
      return isBefore ? drain.restackDiff(phase.pr).before : drain.restackDiff(phase.pr).after;
    },
  };
}
