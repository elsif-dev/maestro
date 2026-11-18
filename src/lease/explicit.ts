import { DatabaseSync } from "node:sqlite";
import {
  admitExplicit,
  cancelExplicit,
  LEASE_THRESHOLD_UNKNOWN,
  LEASE_UNAVAILABLE,
  LEASE_WIDER_THAN_CAPACITY,
  newProof,
  openLease,
  pollExplicit,
  releaseExplicit,
  type LeaseDeps,
} from "./db.ts";
import { effectiveThreshold, readSnapshot } from "./admission.ts";
import { sizeExplicit, type ExplicitKind, type HistoryReader } from "./size.ts";

export type OwnerIdentity = {
  ownerKey: string;
  checkout: string;
  runId: string | null;
  attemptN: number | null;
  holder?: { pid: number; start: string; bootId: string };
  /** F4 admission priority, derived by the server from the trusted run record (#235); absent means routine. */
  priority?: 0 | 1;
};

export type ExplicitServiceDeps = {
  dbPath: string;
  leaseDeps: LeaseDeps;
  cap: number | undefined;
  maxWaitS: number | undefined;
  sizeReader: HistoryReader;
  resolveOwner: (requireHolder?: boolean) => OwnerIdentity;
};

export type AcquireResult =
  | { lease_id: number; state: "granted" }
  | { lease_id: number; state: "queued"; lease_position: number; lease_wait_s: number };
export type PollResult = AcquireResult | { lease_id: number; state: "cancelled" | "released" | "expired" | "reclaimed" };
export type TerminalResult = { lease_id: number; state: "cancelled" | "released" | "expired" | "reclaimed" };

function serviceError(message: string): Error {
  const error = new Error(message);
  // Keep Error.message exact and make anchored error matchers see the approved text.
  error.name = "";
  return error;
}

function unavailable(): Error { return serviceError(LEASE_UNAVAILABLE); }

function elapsedWait(dbPath: string, id: number, now: number): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT enqueued_at FROM lease WHERE id = ? AND kind = 'explicit'").get(id) as { enqueued_at: number } | undefined;
    if (!row) throw unavailable();
    return Math.round(Math.max(0, now - Number(row.enqueued_at)) / 100) / 10;
  } finally {
    db.close();
  }
}

function outcome(result: { ok: "granted"; id: number } | { ok: "queued"; id: number; position: number }, deps: ExplicitServiceDeps): AcquireResult {
  if (result.ok === "granted") return { lease_id: result.id, state: "granted" };
  return {
    lease_id: result.id,
    state: "queued",
    lease_position: result.position,
    lease_wait_s: elapsedWait(deps.dbPath, result.id, deps.leaseDeps.now()),
  };
}

export function createExplicitLeaseService(deps: ExplicitServiceDeps): {
  acquire(command: string, kind?: ExplicitKind): AcquireResult;
  poll(leaseId: number): PollResult;
  cancel(leaseId: number): TerminalResult;
  release(leaseId: number): TerminalResult;
} {
  function actionError(result: { ok: "error"; reason: string } | { ok: "unavailable" }): never {
    if (result.ok === "unavailable") throw unavailable();
    throw serviceError(result.reason);
  }

  return {
    acquire(command, kind) {
      const owner = deps.resolveOwner(true);
      if (!owner.holder) throw serviceError("worker run has no live attempt");
      openLease(deps.dbPath, deps.leaseDeps);
      const sized = sizeExplicit(command, owner.checkout, deps.sizeReader, kind);
      const threshold = effectiveThreshold(deps.cap, readSnapshot(deps.leaseDeps.hostProbe).cores);
      if (threshold === undefined) throw serviceError(LEASE_THRESHOLD_UNKNOWN);
      if (sized.width > threshold) throw serviceError(LEASE_WIDER_THAN_CAPACITY);
      const now = deps.leaseDeps.now();
      const result = admitExplicit(deps.dbPath, deps.leaseDeps, {
        ownerKey: owner.ownerKey,
        checkout: owner.checkout,
        command: sized.commands[0].command,
        commands: sized.commands,
        width: sized.width,
        rssBytes: sized.rssBytes,
        estDurationMs: sized.estDurationMs,
        priority: owner.priority ?? 0,
        runId: owner.runId,
        attemptN: owner.attemptN,
        holder: owner.holder,
        proof: newProof(),
        waitUntil: deps.maxWaitS === undefined ? null : now + deps.maxWaitS * 1000,
      }, deps.cap);
      if (result.ok === "refused") throw serviceError(result.reason);
      if (result.ok === "rejected") throw serviceError(result.reason);
      return outcome(result, deps);
    },
    poll(leaseId) {
      const owner = deps.resolveOwner();
      const result = pollExplicit(deps.dbPath, deps.leaseDeps, leaseId, owner.ownerKey, deps.cap);
      if (result.ok === "unavailable") throw unavailable();
      if (result.ok === "receipt") return { lease_id: result.id, state: result.state };
      return outcome(result, deps);
    },
    cancel(leaseId) {
      const owner = deps.resolveOwner();
      const result = cancelExplicit(deps.dbPath, deps.leaseDeps, leaseId, owner.ownerKey, deps.cap);
      if (result.ok === "error" || result.ok === "unavailable") actionError(result);
      return { lease_id: result.id, state: result.ok === "receipt" ? result.state : result.ok };
    },
    release(leaseId) {
      const owner = deps.resolveOwner();
      const result = releaseExplicit(deps.dbPath, deps.leaseDeps, leaseId, owner.ownerKey, deps.cap);
      if (result.ok === "error" || result.ok === "unavailable") actionError(result);
      return { lease_id: result.id, state: result.ok === "receipt" ? result.state : result.ok };
    },
  };
}
