import type { MergeQueueBatch, MergeQueueBatchMember, QueueEntry } from "../store/store.ts";
import type { BatchMergeDeps, BatchMergeResult, MergeBoundary, MergeStackResult } from "./boundaries.ts";
import { removeMemberAndRetest, reviewerRejection, type RemovalDeps } from "./member-removal.ts";
import { transition } from "./queue.ts";
import { judge, type Check } from "../pr/checks.ts";

type Deps = MergeBoundary & BatchMergeDeps;
type MergeStop = Extract<MergeStackResult, { kind: "stop" }>;
type MemberPrefix = { entryId: number; expectedTree: string };
const precondition = { kind: "handoff" as const, reason: "precondition" as const };
export const CHECK_POLL_BOUND_MS = 15 * 60 * 1000;
export const CHECK_POLL_INTERVAL_MS = 30_000;
export const CHECK_PENDING_CAP_MS = 60 * 60 * 1000;

function terminalState(state: string | undefined): boolean {
  return state === "merged" || state === "failed" || state === "bounced" || state === "dequeued";
}

function activeMembers(batch: MergeQueueBatch, deps: Deps) {
  return batch.members.filter(member => !terminalState(deps.store.mergeQueue.get(member.entry_id)?.state));
}

async function validMember(batch: MergeQueueBatch, member: MergeQueueBatchMember, expectedTree: string, deps: Deps): Promise<QueueEntry | undefined> {
  const entry = deps.store.mergeQueue.get(member.entry_id);
  if (!entry || !expectedTree.trim() || !member.review_run_id?.trim() || !deps.approvalOf(entry)) return undefined;
  if (entry.state !== "integrating" && entry.state !== "merging") return undefined;
  if (entry.merge_sha) return undefined;
  try { await deps.headManifest.validateHead(batch, entry, expectedTree); }
  catch { return undefined; }
  return entry;
}

function green(batch: MergeQueueBatch): BatchMergeResult | undefined {
  if (batch.qa_class === "real_red" || batch.qa_class === "inconclusive") return { kind: "handoff", reason: "not_green" };
  if (batch.qa_class !== "green" || !batch.qa_run_id?.trim() ||
      !batch.members.length || batch.members.some(member => !member.expected_tree?.trim()) ||
      batch.tested_tree !== batch.members.at(-1)?.expected_tree) return precondition;
  return undefined;
}

function incident(deps: Deps, batchId: number): MergeStop | undefined {
  const latest = deps.store.mergeQueue.batches.latestUnresolvedIncident();
  if (latest?.batchId === batchId) return { kind: "stop", reason: latest.state };
  return undefined;
}

function stopped(batch: MergeQueueBatch, deps: Deps): MergeStop | undefined {
  const found = incident(deps, batch.id);
  if (found) return found;
  if (batch.resolve_cursor?.startsWith("uncertain_merge:")) return { kind: "stop", reason: "uncertain_merge" };
  return undefined;
}

function advanceVerifiedBase(deps: Deps, batchId: number, fromBase: string, toBase: string): void {
  const open = deps.store.mergeQueue.batches.readOpen({ id: batchId });
  if (!open) throw new Error(`merge queue: batch ${batchId} is not open`);
  if (open.base_tree === toBase) return;
  if (!deps.store.mergeQueue.batches.advanceBase(batchId, fromBase, toBase, deps.clock.now())) {
    throw new Error(`merge queue: could not advance base for batch ${batchId}`);
  }
}

function readMain(deps: Deps): string | undefined {
  try { return deps.mainTree()?.trim() || undefined; }
  catch { return undefined; }
}

/** Fetch, then read. A fetch failure is the same missing-main result as a `mainTree` throw. */
async function readFreshMain(deps: Deps): Promise<string | undefined> {
  try { await deps.refreshMain?.(); }
  catch { return undefined; }
  return readMain(deps);
}

async function handoffExternalMove(deps: Deps, batchId: number, actual: string): Promise<MergeStackResult> {
  if (!deps.restackSurvivors) return precondition;
  try { await deps.restackSurvivors(batchId, actual); }
  catch { return precondition; }
  recordRestackReason(batchId, deps, "restacked on external main tree; new QA required");
  return { kind: "handoff", reason: "external_move" };
}

// Walk a merged member by the prefix this stack derived, matching the member loop's replay.
// The stored full-batch tree can differ from that prefix; using it treats a crash before
// advanceBase as an external move. Without a derivation, only the durable base is comparable.
async function externalMoveIfMainMoved(
  deps: Deps,
  batchId: number,
  members: readonly MergeQueueBatchMember[],
  main: string,
  durableBase: string,
  prefixes?: readonly MemberPrefix[],
): Promise<MergeStackResult | undefined> {
  const derivedOf = new Map(prefixes?.map(prefix => [prefix.entryId, prefix.expectedTree]));
  let base = durableBase;
  for (const member of members) {
    const state = deps.store.mergeQueue.get(member.entry_id)?.state;
    if (state === "merged") {
      const expected = derivedOf.get(member.entry_id)?.trim();
      if (expected) base = expected;
      continue;
    }
    if (terminalState(state)) continue;
    if (main !== base) return await handoffExternalMove(deps, batchId, main);
    return undefined;
  }
  return undefined;
}

function recordRestackReason(batchId: number, deps: Deps, reason: string): void {
  const batch = deps.store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) throw new Error(`merge queue: batch ${batchId} is not open after restack`);
  deps.store.tx(() => {
    for (const member of activeMembers(batch, deps)) {
      const entry = deps.store.mergeQueue.get(member.entry_id);
      if (!entry || !deps.store.mergeQueue.cas(entry.id, { state: entry.state }, {
        state: entry.state, reason, updated_at: deps.clock.now(),
      })) throw new Error(`merge queue: could not record restack reason for entry ${member.entry_id}`);
    }
  });
}

function derivePrefixes(
  batch: MergeQueueBatch,
  members: readonly MergeQueueBatchMember[],
  path: string,
  base: string,
  testedTree: string,
  deps: Deps,
): MemberPrefix[] | undefined {
  let derived: string[];
  try {
    // A later half's base is the prefix the previous half published. The stack worktree is
    // still prepared at the original base, so retarget it before reset. resetStack itself
    // still rejects any base it was not prepared at.
    deps.stack.reprepareStack?.(batch.id, path, base);
    deps.stack.resetStack(batch.id, path, base);
    derived = [];
    for (const member of members) {
      const entry = deps.store.mergeQueue.get(member.entry_id);
      if (!entry) return undefined;
      const sourceSha = deps.store.mergeQueue.batches.sourceShaOf(batch.id, entry.id);
      const applied = deps.stack.apply(sourceSha ? { ...entry, sourceSha } : entry, path);
      if (applied.class === "non_trivial") return undefined;
      const tree = applied.tree.trim();
      if (!tree) return undefined;
      derived.push(tree);
    }
  } catch {
    return undefined;
  }
  if (derived.at(-1) !== testedTree) return undefined;
  return members.map((member, index) => ({ entryId: member.entry_id, expectedTree: derived[index]! }));
}

async function publishHead(batch: MergeQueueBatch, prefix: MemberPrefix, index: number, path: string, baseCommit: string, deps: Deps): Promise<boolean> {
  const entry = deps.store.mergeQueue.get(prefix.entryId);
  if (!entry) return false;
  try { await deps.headManifest.pushAndRecord(batch, entry, index + 1, path, baseCommit, {}, prefix.expectedTree); }
  catch { return false; }
  return true;
}

async function syncHeads(batch: MergeQueueBatch, prefixes: readonly MemberPrefix[], path: string, deps: Deps): Promise<boolean> {
  const open = deps.store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!open) return false;
  const baseCommit = deps.stack.preparedBaseCommit?.(batch.id) ?? open.base_tree;
  const stale = new Set(prefixes.filter(prefix => {
    const manifest = deps.headManifest.headOf(prefix.entryId);
    return manifest !== undefined && manifest.tree !== prefix.expectedTree;
  }).map(prefix => prefix.entryId));
  for (const [index, prefix] of prefixes.entries()) {
    if (!stale.has(prefix.entryId)) continue;
    if (!await publishHead(open, prefix, index, path, baseCommit, deps)) return false;
  }
  for (const [index, prefix] of prefixes.entries()) {
    if (deps.store.mergeQueue.batches.headOf(batch.id, prefix.entryId)) continue;
    const sha = deps.headManifest.headOf(prefix.entryId)?.sha;
    if (sha) {
      if (!deps.store.mergeQueue.batches.recordHead(batch.id, prefix.entryId, sha, deps.clock.now())) return false;
      continue;
    }
    if (!await publishHead(open, prefix, index, path, baseCommit, deps)) return false;
  }
  return true;
}

function pendingMsOf(batch: MergeQueueBatch, entryId: number, deps: Deps): number {
  return deps.store.mergeQueue.batches.readOpen({ id: batch.id })?.members.find(row => row.entry_id === entryId)?.checks_pending_ms ?? 0;
}

type RemovalHandoff = { kind: "closed" } | { kind: "handoff"; reason: "gate_refused" | "precondition" };

/**
 * Removes a member and maps the result the way both callers need: `closed` stays `closed`, a
 * `refused` removal did not bounce anyone so it is never reported as `gate_refused`, and
 * `retest`/`pending` take the caller's handoff reason.
 */
async function removalHandoff(
  batch: MergeQueueBatch,
  entryId: number,
  outcome: { kind: "bounced"; reason: string },
  deps: Deps,
  boundReason: "gate_refused" | "precondition",
): Promise<RemovalHandoff> {
  const removalDeps: RemovalDeps = {
    store: deps.store, clock: deps.clock, stack: deps.stack, diff: deps.diff,
    lockIdentity: deps.lockIdentity, checkoutRoot: deps.checkoutRoot,
  };
  const removal = await removeMemberAndRetest(batch, entryId, outcome, removalDeps);
  if (removal.kind === "closed") return { kind: "closed" };
  if (removal.kind === "refused") return precondition;
  return { kind: "handoff", reason: boundReason };
}

/**
 * Ends this call's check poll: either the cumulative poll time (the durable `checks_pending_ms`
 * total plus this call's own window) has reached the cap, which is that PR's own gate refusal, or
 * it persists this window's actual elapsed time and hands off. Wall-clock time between calls
 * (driver downtime) is never compared against the cap, only time actually spent polling.
 */
async function checksPendingHandoff(
  batch: MergeQueueBatch,
  entry: QueueEntry,
  priorMs: number,
  windowElapsedMs: number,
  lastChecks: readonly Check[],
  deps: Deps,
): Promise<MergeStackResult> {
  if (priorMs + windowElapsedMs >= CHECK_PENDING_CAP_MS) {
    const names = lastChecks.filter(check => check.state !== "pass").map(check => check.name).join(", ");
    const reason = `checks: checks still pending after 60m: ${names}`;
    return removalHandoff(batch, entry.id, { kind: "bounced", reason }, deps, "gate_refused");
  }
  if (windowElapsedMs > 0) deps.store.mergeQueue.batches.addChecksPendingMs(batch.id, entry.id, windowElapsedMs, deps.clock.now());
  return { kind: "handoff", reason: "checks_pending" };
}

/**
 * One check, shared by `mergeBatch`'s and `mergeStack`'s pre-loop `validMember` passes and by
 * the shared member loop itself: a concluded not-approve is removed before any of the three
 * sites would otherwise return `precondition` for that member. A missing or still-polling
 * reviewer returns `undefined` here, so the caller's own precondition path still applies and
 * nobody is bounced.
 */
async function reviewerRejectionHandoff(
  batch: MergeQueueBatch,
  current: MergeQueueBatch,
  member: MergeQueueBatchMember,
  deps: Deps,
): Promise<RemovalHandoff | undefined> {
  const entry = deps.store.mergeQueue.get(member.entry_id);
  if (!entry) return undefined;
  const rejection = reviewerRejection(deps.store, current, entry);
  if (rejection === undefined) return undefined;
  return removalHandoff(batch, entry.id, { kind: "bounced", reason: rejection }, deps, "precondition");
}

async function mergeMembers(
  batch: MergeQueueBatch,
  prefixes: readonly MemberPrefix[],
  deps: Deps,
  mode: "batch" | "stack",
  qaRunId?: string,
): Promise<MergeStackResult> {
  const { store, clock } = deps;
  let current = store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!current) return precondition;
  let base = current.base_tree;
  for (const prefix of prefixes) {
    current = store.mergeQueue.batches.readOpen({ id: batch.id });
    if (!current) return precondition;
    const fresh = current.members.find(row => row.entry_id === prefix.entryId);
    if (!fresh) continue;
    const rawEntry = store.mergeQueue.get(fresh.entry_id);
    const state = rawEntry?.state;
    const expectedTree = prefix.expectedTree;
    if (state === "merged") {
      const actual = expectedTree.trim() ? await readFreshMain(deps) : undefined;
      // Main at this prefix means the merge committed and advanceBase did not. Publish the
      // base and do not call prMerge again. Main elsewhere keeps the previous walk so the
      // next live member still takes the external-move handoff; do not stop here.
      if (expectedTree.trim() && actual === expectedTree) {
        advanceVerifiedBase(deps, batch.id, base, expectedTree);
        base = expectedTree;
        continue;
      }
      base = expectedTree.trim() ? expectedTree : base;
      continue;
    }
    if (terminalState(state)) continue;
    if (mode === "batch" && (green(current) || current.qa_run_id !== qaRunId)) return precondition;
    const rejected = await reviewerRejectionHandoff(batch, current, fresh, deps);
    if (rejected) return rejected;
    const entry = await validMember(current, fresh, expectedTree, deps);
    if (!entry) return precondition;
    const actual = await readFreshMain(deps);
    if (!actual) return precondition;
    if (actual !== base) return await handoffExternalMove(deps, batch.id, actual);
    if (deps.memberChecks && entry.state !== "merging") {
      const poll = deps.checkPoll;
      const startedAt = clock.now();
      const boundMs = poll?.boundMs ?? CHECK_POLL_BOUND_MS;
      const intervalMs = poll?.intervalMs ?? CHECK_POLL_INTERVAL_MS;
      const appearMs = poll?.appearMs ?? 600_000;
      const sleep = poll?.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
      const priorMs = pendingMsOf(batch, entry.id, deps);
      let lastChecks: readonly Check[] = [];
      try {
        for (;;) {
          const elapsed = clock.now() - startedAt;
          if ((poll?.deadlineAt !== undefined && clock.now() >= poll.deadlineAt) || elapsed >= boundMs) {
            return checksPendingHandoff(batch, entry, priorMs, elapsed, lastChecks, deps);
          }
          poll?.onWait?.({ pr: entry.pr, since: startedAt });
          let checks;
          try { checks = await deps.memberChecks(entry); }
          catch {
            const elapsedAtThrow = clock.now() - startedAt;
            if (elapsedAtThrow > 0) store.mergeQueue.batches.addChecksPendingMs(batch.id, entry.id, elapsedAtThrow, clock.now());
            return { kind: "handoff", reason: "read_error" };
          }
          lastChecks = checks;
          const checkedAt = clock.now();
          const windowElapsed = checkedAt - startedAt;
          const verdict = judge([...checks], { elapsedMs: windowElapsed, appearMs });
          if (verdict === "red") {
            const names = checks.filter(check => check.state === "fail").map(check => check.name).join(", ");
            const reason = `checks: checks failed: ${names}`;
            return removalHandoff(batch, entry.id, { kind: "bounced", reason }, deps, "gate_refused");
          }
          if (verdict === "green" || verdict === "no_checks") {
            store.mergeQueue.batches.resetChecksPendingMs(batch.id, entry.id, clock.now());
            break;
          }
          if ((poll?.deadlineAt !== undefined && checkedAt >= poll.deadlineAt) || windowElapsed >= boundMs) {
            return checksPendingHandoff(batch, entry, priorMs, windowElapsed, lastChecks, deps);
          }
          await sleep(intervalMs);
        }
      } finally {
        poll?.onWait?.(undefined);
      }
      const afterPoll = await readFreshMain(deps);
      if (!afterPoll) return precondition;
      if (afterPoll !== base) return await handoffExternalMove(deps, batch.id, afterPoll);
    }
    if (entry.state !== "merging") transition(store, clock.now(), entry.pr, "merging");
    const result = await deps.prMerge(entry);
    const failed = result.gates.filter(gate => !gate.ok);
    if (failed.some(gate => gate.error?.op === "merge") || (result.merged && !result.merge_sha?.trim())) {
      if (!store.mergeQueue.batches.setResolveCursor(batch.id, `uncertain_merge:${entry.id}:${clock.now()}`, clock.now())) {
        return { kind: "stop", reason: "uncertain_merge" };
      }
      return { kind: "stop", reason: "uncertain_merge" };
    }
    if (failed.some(gate => gate.error?.op === "read")) return { kind: "handoff", reason: "read_error" };
    if (!result.merged) {
      if (failed.length === 1 && failed[0]!.name === "auto_merge") {
        if (store.mergeQueue.batches.claimedMemberCount(batch.id) === 1) {
          transition(store, clock.now(), entry.pr, "awaiting_human_merge");
          return { kind: "stop", reason: "awaiting_human_merge" };
        }
        return removalHandoff(batch, entry.id, { kind: "bounced",
          reason: "auto_merge was disabled while this batch was open; re-enqueue to integrate solo" }, deps, "gate_refused");
      }
      const reason = failed.map(gate => `${gate.name}: ${gate.detail}`).join("; ") || "pr_merge refused";
      return removalHandoff(batch, entry.id, { kind: "bounced", reason }, deps, "gate_refused");
    }
    const mergeSha = result.merge_sha!.trim();
    const after = await readFreshMain(deps);
    const incidentBase = {
      batchId: batch.id, entryId: entry.id, landedPr: entry.pr, mergeSha,
      expectedTree, drain: "stopped" as const,
      nextStep: "inspect the incident and reconcile main before deciding what to do next", at: clock.now(),
    };
    if (!after) {
      store.tx(() => {
        if (!store.mergeQueue.cas(entry.id, { state: "merging" }, { state: "merging", merge_sha: mergeSha, updated_at: clock.now() })) {
          throw new Error(`merge queue: could not record pending merge SHA for entry ${entry.id}`);
        }
        store.mergeQueue.batches.recordIncident({ ...incidentBase, actualTree: null, state: "pending_comparison" });
      });
      return { kind: "stop", reason: "pending_comparison" };
    }
    if (after !== expectedTree) {
      const openBatch = current;
      store.tx(() => {
        transition(store, clock.now(), entry.pr, "merged", { merge_sha: mergeSha });
        for (const survivor of openBatch.members) {
          if (survivor.entry_id === entry.id) continue;
          const other = store.mergeQueue.get(survivor.entry_id);
          if (other && !terminalState(other.state)) {
            transition(store, clock.now(), other.pr, "failed", {
              reason: `batch stopped after tree mismatch; expected_tree=${survivor.expected_tree}; actual_tree=${after}`,
            });
          }
        }
        store.mergeQueue.batches.recordIncident({ ...incidentBase, actualTree: after, state: "confirmed_mismatch" });
      });
      return { kind: "stop", reason: "confirmed_mismatch" };
    }
    store.tx(() => {
      transition(store, clock.now(), entry.pr, "merged", { merge_sha: mergeSha });
      advanceVerifiedBase(deps, batch.id, base, expectedTree);
    });
    base = expectedTree;
  }
  if (store.mergeQueue.batches.closeTerminal(batch.id, clock.now())) return { kind: "closed" };
  if (mode === "stack" && store.mergeQueue.batches.readOpen({ id: batch.id })) return { kind: "merged" };
  return precondition;
}

export async function mergeBatch(batch: MergeQueueBatch, deps: Deps): Promise<BatchMergeResult> {
  const current = deps.store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!current) return precondition;
  const stop = stopped(current, deps);
  if (stop) return stop;
  const verdict = green(current);
  if (verdict) return verdict;
  for (const member of activeMembers(current, deps)) {
    const rejected = await reviewerRejectionHandoff(batch, current, member, deps);
    if (rejected) return rejected;
    if (!await validMember(current, member, member.expected_tree ?? "", deps)) return precondition;
  }
  if (typeof deps.mainTree !== "function" || !(await readFreshMain(deps))) return precondition;
  const prefixes = current.members.map(member => ({ entryId: member.entry_id, expectedTree: member.expected_tree ?? "" }));
  const result = await mergeMembers(batch, prefixes, deps, "batch", current.qa_run_id);
  if (result.kind === "merged") return precondition;
  return result;
}

export async function mergeStack(
  batch: MergeQueueBatch,
  entryIds: readonly number[],
  base: string,
  testedTree: string,
  deps: Deps,
): Promise<MergeStackResult> {
  const current = deps.store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!current) return precondition;
  const stop = stopped(current, deps);
  if (stop) return stop;
  if (current.base_tree !== base) return precondition;
  const path = current.stack_worktree;
  if (!path) return precondition;
  if (entryIds.length === 0 || new Set(entryIds).size !== entryIds.length) return precondition;
  const members: MergeQueueBatchMember[] = [];
  for (const id of entryIds) {
    const member = current.members.find(row => row.entry_id === id);
    if (!member) return precondition;
    members.push(member);
  }
  if (typeof deps.mainTree !== "function") return precondition;
  const main = await readFreshMain(deps);
  if (!main) return precondition;
  const prefixes = derivePrefixes(current, members, path, base, testedTree, deps);
  const moved = await externalMoveIfMainMoved(deps, batch.id, members, main, current.base_tree, prefixes);
  if (moved) return moved;
  if (!prefixes) return precondition;
  if (!await syncHeads(current, prefixes, path, deps)) return precondition;
  const prepared = deps.store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!prepared) return precondition;
  for (const prefix of prefixes) {
    if (terminalState(deps.store.mergeQueue.get(prefix.entryId)?.state)) continue;
    const row = prepared.members.find(member => member.entry_id === prefix.entryId);
    if (!row) return precondition;
    const rejected = await reviewerRejectionHandoff(batch, prepared, row, deps);
    if (rejected) return rejected;
    if (!await validMember(prepared, row, prefix.expectedTree, deps)) return precondition;
  }
  return mergeMembers(batch, prefixes, deps, "stack");
}
