import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { checkPath } from "./check.ts";
import { approvalCommit, changedSinceApproval } from "./history.ts";
import { docType, parseDoc, setStatus, type DocType } from "./doc.ts";
import { approvalMessage } from "./stages.ts";
import { FeatureError, type FeatureRef } from "./ref.ts";
import { hashRenderables, type RenderableHashes } from "../ux/renderables.ts";
import { classifyUxPath, recordUxApproval, startUx, type UxGateEvents } from "./ux-gate.ts";
import { GateError } from "./gate-error.ts";
import { revisionHash, renderGateAudit } from "./gate-doc.ts";
import { recordGateWait } from "./gate-wait.ts";
import type { GateEvent, GateEvents, GateEventsReader } from "../store/store.ts";

export type Approval = { root: string; path: string; type: DocType; key: string; commit: string; ref: FeatureRef; env: Record<string, string> };
export type Mirror = (a: Approval) => Promise<void>;

type ApprovalResult = { commit: string; type: DocType; key: string; mirror: "done" | "skipped" | { error: string }; warning?: string; ux_approval?: { digest: string; files: number } }
  | { error: 'store_unavailable'; stage: 'ux' }
  | { error: 'ux_mockups_unavailable'; stage: 'ux'; reason: string };
type ApproveInput = { root: string; path: string; ref: FeatureRef; roles: string[]; env: Record<string, string>; mirror?: Mirror; events?: UxGateEvents; now?: () => number;
  autoApprove?: string[]; gateEvents?: GateEvents; gateWaitEvents?: GateEvents; preOptInClassification?: (events: GateEvent[]) => boolean };

/** Returns undefined for store failures and a structured result for unsafe mockups. */
function classifyForApproval(o: ApproveInput, events: UxGateEvents): 'rendered' | 'prose' | 'new' | undefined | { error: 'ux_mockups_unavailable'; stage: 'ux'; reason: string } {
  let readFailed = false;
  const reader: Pick<UxGateEvents, 'forGate'> = {
    forGate: (...args) => {
      try { return events.forGate(...args); }
      catch (error) { readFailed = true; throw error; }
    },
  };
  try { return classifyUxPath({ root: o.root, ref: o.ref, docPath: o.path, reader }).path; }
  catch (error) {
    if (readFailed) return undefined;
    return { error: 'ux_mockups_unavailable', stage: 'ux', reason: error instanceof Error ? error.message : String(error) };
  }
}

function git(root: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

type GateStage = "hld" | "qa-plan" | "plan";
type GateData = Record<string, unknown>;
const data = (event: GateEvent): GateData => event.data as GateData;
const gateStage = (type: DocType): GateStage | undefined => type === "architecture" ? "hld" : type === "qa-plan" || type === "plan" ? type : undefined;

function requireGateEvidence(o: { root: string; path: string; ref: FeatureRef; type: DocType; events: GateEventsReader;
  preOptInClassification?: (events: GateEvent[]) => boolean }): { text: string; hash: string; events: GateEvent[] } {
  const stage = gateStage(o.type)!;
  const text = readFileSync(`${o.root}/${o.path}`, "utf8");
  const hash = revisionHash(text, o.path);
  const events = o.events.forGate(o.ref.key, stage, o.path);
  const verdicts = events.filter(event => event.type === "human_verdict");
  const latestHuman = verdicts.at(-1);
  const changedRequest = latestHuman && (data(latestHuman).verdict === "changes-requested" || data(latestHuman).verdict === "changes_requested");
  const criticPath = events.some(event => event.type === "escalation" ||
    event.type === "human_path" && data(event).source !== "pre-opt-in ask");
  const pathEntered = criticPath || events.some(event => event.type === "human_path") ||
    (o.preOptInClassification?.(events) ?? false);
  const classifiedPreOptIn = o.preOptInClassification?.(events) ?? false;
  const humanApproval = latestHuman && data(latestHuman).verdict === "approve" && data(latestHuman).revision_hash === hash &&
    (criticPath ? pathEntered : classifiedPreOptIn ? data(latestHuman).source === "pre-opt-in ask" &&
      data(latestHuman).path_reason === "pre-opt-in ask" : pathEntered);
  const critic = events.findLast(event => {
    if (event.type !== "round" || data(event).outcome !== "approve") return false;
    const round = data(event);
    return Array.isArray(round.findings) && typeof round.strongest_objection === "string" && !!round.strongest_objection.trim() &&
      typeof round.same_runtime === "boolean" && (round.findings as GateData[]).every(f => typeof f.text === "string" &&
        typeof f.blocking === "boolean" && f.blocking === false);
  });
  const criticHash = critic ? String(data(critic).revision_hash ?? "") : "";
  if (humanApproval) return { text, hash, events };
  if (changedRequest || latestHuman && data(latestHuman).verdict === "approve") {
    const verdictHash = String(data(latestHuman!).revision_hash ?? "");
    if (verdictHash !== hash) throw new GateError("stale_hash", `Human verdict for ${o.path} is stale.`, { path: o.path, current_revision_hash: hash, verdict_revision_hash: verdictHash });
    throw new GateError("gate_evidence", `No eligible matching approval evidence for ${o.path}.`, { path: o.path });
  }
  if (criticHash && criticHash !== hash)
    throw new GateError("stale_hash", `Critic approval for ${o.path} is stale.`, { path: o.path, current_revision_hash: hash, verdict_revision_hash: criticHash });
  if (!critic || criticHash !== hash) throw new GateError("gate_evidence", `No complete matching approval evidence for ${o.path}.`, { path: o.path });
  return { text, hash, events };
}

export async function approve(o: ApproveInput): Promise<ApprovalResult> {
  const type = docType(o.path);
  if (!type) throw new FeatureError("findings", `1 findings; run maestro feature check ${o.path}`);
  const findings = checkPath(o.root, o.path, o.roles);
  if (findings.length) throw new FeatureError("findings", `${findings.length} findings; run maestro feature check ${o.path}`);

  let ux: RenderableHashes | undefined;
  if (type === 'ux' && o.ref.kind === 'feature' && o.events) {
    const path = classifyForApproval(o, o.events);
    if (path === undefined) return { error: 'store_unavailable', stage: 'ux' };
    if (typeof path === 'object') return path;
    if (path !== 'prose') {
      ux = hashRenderables(join(o.root, o.ref.folder!, 'mockups'));
      const start = startUx({ events: o.events, featureKey: o.ref.key, docPath: o.path, now: o.now ?? Date.now });
      if ('result' in start) return { error: 'store_unavailable', stage: 'ux' };
    }
  }
  const listed = gateStage(type) && o.autoApprove?.includes(gateStage(type)!);
  if (listed && !o.gateEvents) throw new GateError("gate_evidence", `Gate store is unavailable for ${o.path}.`, { path: o.path });
  const gate = listed ? requireGateEvidence({ root: o.root, path: o.path, ref: o.ref, type, events: o.gateEvents!, preOptInClassification: o.preOptInClassification }) : undefined;

  const text = gate?.text ?? readFileSync(`${o.root}/${o.path}`, "utf8");
  const parsed = parseDoc(o.path, text);
  const message = approvalMessage(type, o.ref.key);
  if (parsed.status === "Approved" && git(o.root, o.env, "status", "--porcelain", "--", o.path) === "") {
    const existing = approvalCommit(o.root, o.path, type, o.ref.key, o.env);
    if (existing && !changedSinceApproval(o.root, o.path, type, o.ref.key, o.env)) {
      const prior = ux && o.events?.forGate(o.ref.key, 'ux', posix.normalize(o.path))
        .find((row) => row.unique_key === `ux_approval:${existing}`);
      const priorDigest = prior?.data && typeof prior.data === 'object' && 'digest' in prior.data ? prior.data.digest : undefined;
      if (!gate && (!ux || priorDigest === ux.digest)) return finishApproval(o, type, existing, ux);
    }
    if (gate) {
      const current = readFileSync(`${o.root}/${o.path}`, "utf8");
      const checked = requireGateEvidence({ root: o.root, path: o.path, ref: o.ref, type, events: o.gateEvents!, preOptInClassification: o.preOptInClassification });
      if (checked.hash !== gate.hash) throw new GateError("stale_hash", `Document changed during approval for ${o.path}.`, { path: o.path, current_revision_hash: checked.hash, verdict_revision_hash: gate.hash });
      const refreshed = renderGateAudit(current, checked.events);
      if (existing && !changedSinceApproval(o.root, o.path, type, o.ref.key, o.env) && refreshed === current)
        return mirrorResult(o, type, existing);
      writeFileSync(`${o.root}/${o.path}`, setStatus(refreshed, "Approved"));
      git(o.root, o.env, "add", "--", o.path);
      git(o.root, o.env, "commit", "--only", "-m", message, "--", o.path);
      return mirrorResult(o, type, git(o.root, o.env, "rev-parse", "HEAD"));
    }
    // The approved content is already committed, so record approval with an empty marker commit.
    if (ux) verifyDigest(o, ux.digest);
    git(o.root, o.env, "commit", "--only", "--allow-empty", "-m", message);
    return finishApproval(o, type, git(o.root, o.env, "rev-parse", "HEAD"), ux);
  }

  if (ux) verifyDigest(o, ux.digest);
  if (gate) {
    const fresh = readFileSync(`${o.root}/${o.path}`, "utf8");
    const checked = requireGateEvidence({ root: o.root, path: o.path, ref: o.ref, type, events: o.gateEvents!, preOptInClassification: o.preOptInClassification });
    if (checked.hash !== gate.hash) throw new GateError("stale_hash", `Document changed during approval for ${o.path}.`, { path: o.path, current_revision_hash: checked.hash, verdict_revision_hash: gate.hash });
    const refreshed = renderGateAudit(fresh, checked.events);
    writeFileSync(`${o.root}/${o.path}`, setStatus(refreshed, "Approved"));
  } else writeFileSync(`${o.root}/${o.path}`, setStatus(text, "Approved"));
  git(o.root, o.env, "add", "--", o.path);
  git(o.root, o.env, "commit", "--only", "-m", message, "--", o.path);
  const commit = git(o.root, o.env, "rev-parse", "HEAD");
  return finishApproval(o, type, commit, ux);
}

function verifyDigest(o: ApproveInput, expected: string): RenderableHashes {
  const current = hashRenderables(join(o.root, o.ref.folder!, 'mockups'));
  if (current.digest !== expected) throw new Error('mockup drift during UX approval: renderable digest changed before approval evidence was recorded');
  return current;
}

async function finishApproval(o: ApproveInput, type: DocType, commit: string, ux?: RenderableHashes): Promise<ApprovalResult> {
  if (!ux || !o.events) return mirrorResult(o, type, commit);
  verifyDigest(o, ux.digest);
  const recorded = recordUxApproval({ events: o.events, featureKey: o.ref.key, docPath: o.path, commit, digest: ux.digest,
    files: ux.files, at: (o.now ?? Date.now)(), currentDigest: ux.digest });
  if (recorded.revision_hash !== commit || !recorded.data || typeof recorded.data !== 'object'
    || !('digest' in recorded.data) || recorded.data.digest !== ux.digest) {
    throw new Error('mockup drift during UX approval: approval evidence does not match this commit and digest');
  }
  const result = await mirrorResult(o, type, commit);
  return { ...result, ux_approval: { digest: ux.digest, files: ux.files.length } };
}

async function mirrorResult(o: { root: string; path: string; ref: FeatureRef; env: Record<string, string>; mirror?: Mirror;
  gateEvents?: GateEvents; gateWaitEvents?: GateEvents; now?: () => number }, type: DocType, commit: string): Promise<ApprovalResult> {
  const stage = gateStage(type);
  const waitEvents = o.gateEvents ?? o.gateWaitEvents;
  if (stage && waitEvents) {
    try {
      const hash = revisionHash(readFileSync(`${o.root}/${o.path}`, "utf8"), o.path);
      recordGateWait({ root: o.root, env: o.env, ref: o.ref, stage, path: o.path, events: waitEvents, hash, commit, now: o.now });
    } catch { /* wait recording never changes an already-completed approval */ }
  }
  if (!o.mirror) return { commit, type, key: o.ref.key, mirror: "skipped" };
  try {
    await o.mirror({ root: o.root, path: o.path, type, key: o.ref.key, commit, ref: o.ref, env: o.env });
    return { commit, type, key: o.ref.key, mirror: "done" };
  } catch (error) {
    const warning = error instanceof Error ? error.message : String(error);
    return { commit, type, key: o.ref.key, mirror: { error: warning }, warning };
  }
}
