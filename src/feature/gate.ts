import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";
import type { Config } from "../config/schema.ts";
import type { GateEvent, Run, Store } from "../store/store.ts";
import { FeatureError, type FeatureRef } from "./ref.ts";
import { docType } from "./doc.ts";
import { checkPath } from "./check.ts";
import { revisionHash, renderGateAudit } from "./gate-doc.ts";
import { GateError } from "./gate-error.ts";
import { GATE_BLOCKING_REASONS, parseGateVerdict, type GateFinding } from "./gate-verdict.ts";
import { classifyPreOptIn, type PreOptInClassification } from "./opt-in.ts";
import { observeAutoApproveLoad } from "../config/load.ts";
import { findMainCheckout } from "../config/checkout.ts";
import { openStore } from "../store/sqlite.ts";

type Dispatch = (options: { role: string; brief: string; tags: Record<string, string>; cwd: string; worktree: false; detach: true }) => Promise<{ run_id: string }>;
type Input = { root: string; path: string; ref: FeatureRef; authorRunId?: string; config: Config; store: Store;
  dispatch: Dispatch; now: () => number; env: Record<string, string> };
type Data = Record<string, unknown>;
type Envelope = { feature_key: string; stage: string; path: string; revision_hash: string; round_count: number };
type GateResult = Envelope & (
  | { action: "wait"; critic_run_id: string }
  | { action: "revise"; blocking_findings: { text: string; reason: string }[]; failure_reason?: string }
  | { action: "approved"; same_runtime?: boolean; strongest_objection?: string; already_approved?: true }
  | { action: "escalate"; author_position: string; critic_position: string; open_blocking_findings: string[]; strongest_objection: string }
  | { action: "human_path"; entry_reason: string }
  | { action: "pre_opt_in_ask"; entry_reason: "pre-opt-in ask"; ready_at: string; opted_in_at: string }
  | { action: "resubmit"; previous_revision_hash: string; reason: "document_changed_during_review" }
);

const terminal = new Set(["done", "error", "stopped", "timeout", "never_started"]);
const eventData = (event: GateEvent): Data => event.data as Data;
const string = (value: unknown): string => typeof value === "string" ? value : "";

function latest(events: GateEvent[], type: string): GateEvent | undefined {
  return events.findLast(event => event.type === type);
}
function append(o: Pick<Input, "ref" | "store" | "now">, stage: string, path: string, type: string, key: string, data: Data): GateEvent {
  const stored = o.store.gateEvents.appendOnce({ key: o.ref.key, stage, path, version: 1, type, unique_key: key, at: o.now(),
    revision_hash: string(data.revision_hash) || null, data });
  if (stored.type !== type || JSON.stringify(stored.data) !== JSON.stringify(data))
    throw new GateError("store_busy", `Gate event ${key} for ${path} was already reserved with different evidence; retry.`, { path });
  return stored;
}

/** Exact-path check shared by the critic gate and the `gate-ask` surface. */
export function isFeatureStageDoc(ref: FeatureRef, path: string, type: string): boolean {
  const expected = ref.folder && join(ref.folder, `${type}.md`);
  return !!expected && !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep) && path === normalize(expected);
}

/** Record `gate_start` for the current hash, using the same event identity as the critic path. */
export function recordGateStart(o: { root: string; env: Record<string, string>; ref: FeatureRef; path: string; now: () => number; store?: Store; hash?: string }) {
  const path = normalize(o.path);
  const type = docType(path);
  const stage: "hld" | "qa-plan" | "plan" | null = type === "architecture" ? "hld" : type === "qa-plan" || type === "plan" ? type : null;
  if (!stage) throw new GateError("unlisted_stage", `${o.path} is not a listed gate stage.`, { path: o.path });
  const owned = !o.store;
  const store = o.store ?? openStore(join(findMainCheckout(o.root), ".maestro", "maestro.db"));
  try {
    const hash = o.hash ?? revisionHash(readFileSync(join(o.root, path), "utf8"), path);
    const at = o.now();
    const stored = append({ ref: o.ref, store, now: () => at }, stage, path, "gate_start", `gate-start-${hash}`, { revision_hash: hash });
    return { feature_key: o.ref.key, stage, path, revision_hash: hash, recorded: stored.at === at };
  } finally { if (owned) store.close(); }
}
function repairAudit(file: string, events: GateEvent[]): void {
  if (!events.length) return;
  try {
    const text = readFileSync(file, "utf8");
    let rendered = renderGateAudit(text, events);
    if (!text.includes("<!-- maestro:gate-audit:start -->") && text.endsWith("\n")) {
      rendered = rendered.replace("\n\n<!-- maestro:gate-audit:start -->", "\n<!-- maestro:gate-audit:start -->");
      if (rendered.endsWith("<!-- maestro:gate-audit:end -->\n")) rendered = rendered.slice(0, -1);
    }
    if (rendered !== text) writeFileSync(file, rendered);
  } catch { /* Stored events remain authoritative; a later call repairs the projection. */ }
}
function runtime(store: Store, runId: string): string {
  return string(store.attempts(runId).at(-1)?.runtime);
}
function criticRuntime(store: Store, run: Run): string {
  const report = run.report as Data | undefined;
  return string(report?.runtime) || runtime(store, run.id);
}
function roundAttempts(o: Input, stage: string, path: string, round: number, hash: string, completeKey?: string) {
  const events = o.store.gateEvents.forGate(o.ref.key, stage, path);
  return events.filter(e => e.type === "attempt_reserved" && eventData(e).round_number === round &&
    eventData(e).revision_hash === hash).map(reserved => {
    const key = string(eventData(reserved).attempt_key);
    const run = o.store.listRuns({ tags: { gate_attempt: key } }).find(r => r.checkout === o.root);
    const failed = events.find(e => e.type === "attempt_failed" && eventData(e).attempt_key === key);
    return { run_id: run?.id ?? "", outcome: key === completeKey ? "complete" : "failed",
      ...(failed ? { reason: string(eventData(failed).failure_reason) } : {}) };
  });
}
function resultForRound(base: Envelope, round: Data): GateResult {
  if (round.outcome === "approve") return { ...base, action: "approved", same_runtime: round.same_runtime as boolean,
    strongest_objection: string(round.strongest_objection) };
  const findings = (round.findings as GateFinding[] | undefined) ?? [];
  const blocking_findings = findings.filter(f => f.blocking).map(f => ({ text: f.text, reason: f.reason ?? "" }));
  return { ...base, action: "revise", blocking_findings,
    ...(round.outcome === "failed" ? { failure_reason: string(round.failure_reason) || "Both critic attempts failed." } : {}) };
}
function escalation(o: Input, stage: string, path: string, events: GateEvent[], base: Envelope): GateResult {
  const recorded = latest(events, "escalation");
  if (recorded) {
    const data = eventData(recorded);
    return { ...base, action: "escalate", author_position: string(data.author_position), critic_position: string(data.critic_position),
      open_blocking_findings: data.open_blocking_findings as string[], strongest_objection: string(data.strongest_objection) };
  }
  const last = latest(events, "round");
  const data = last ? eventData(last) : {};
  const findings = (data.findings as GateFinding[] | undefined) ?? [];
  const summary = {
    author_position: `Author submitted ${path} at revision ${string(data.revision_hash)}.`,
    critic_position: data.outcome === "failed" ? string(data.failure_reason) : findings.filter(f => f.blocking).map(f => f.text).join("; "),
    open_blocking_findings: findings.filter(f => f.blocking).map(f => f.text),
    strongest_objection: string(data.strongest_objection),
  };
  append(o, stage, path, "escalation", "escalation", { ...summary, revision_hash: base.revision_hash });
  return { ...base, action: "escalate", ...summary };
}
function brief(o: Input, stage: string, path: string, hash: string): string {
  const doc = readFileSync(join(o.root, path), "utf8");
  const prd = doc.match(/^\*\*PRD:\*\*\s*(.+)$/m)?.[1] ?? o.ref.prdPath;
  const architecture = doc.match(/^\*\*Architecture:\*\*\s*(.+)$/m)?.[1] ?? (o.ref.folder ? `${o.ref.folder}/architecture.md` : "architecture.md");
  const lastReason = GATE_BLOCKING_REASONS.at(-1) ?? "";
  const reasons = `${GATE_BLOCKING_REASONS.slice(0, -1).join(", ")}, or ${lastReason}`;
  return `Review stage ${stage} at repository-relative path ${path}. Current revision hash: ${hash}. Evaluate against PRD ${prd} and architecture ${architecture}.\n` +
    `Return version 1 JSON in Report.result, shaped like test/fixtures/gate-verdict.json: ` +
    `{"version":1,"findings":[{"text":"...","blocking":true,"reason":"correctness"}],` +
    `"recommendation":"approve|changes_requested","strongest_objection":"..."}. ` +
    `Every finding needs text and a boolean blocking flag. Blocking reasons are ${reasons}. ` +
    `A blocking finding needs one of those reasons; a nit has blocking:false. Include findings even when empty, an explicit recommendation, and a nonempty strongest_objection.`;
}

/** Advance one durable gate step; the injected dispatch performs one detached reviewer launch. */
export async function stepFeatureGate(o: Input): Promise<GateResult> {
  const path = normalize(o.path);
  const stage = docType(path);
  const gateStage = stage === "architecture" ? "hld" : stage === "qa-plan" || stage === "plan" ? stage : null;
  if (!gateStage || !o.config.workflow.auto_approve.includes(gateStage))
    throw new GateError("unlisted_stage", `${o.path} is not a listed gate stage.`, { path: o.path });
  if (!stage || !isFeatureStageDoc(o.ref, path, stage))
    throw new GateError("gate_evidence", `${o.path} is outside this feature's ${gateStage} document.`, { path: o.path });
  const findings = checkPath(o.root, path, Object.keys(o.config.roles));
  if (findings.length) throw new FeatureError("findings", `${findings.length} findings; run maestro feature check ${path}`);
  const file = join(o.root, path);
  const hash = revisionHash(readFileSync(file, "utf8"), path);
  if (/^\*\*Status:\*\* Approved\s*$/m.test(readFileSync(file, "utf8")) &&
      !execFileSync("git", ["-C", o.root, "status", "--porcelain", "--", path], { encoding: "utf8", env: o.env }).trim())
    return { feature_key: o.ref.key, stage: gateStage, path, revision_hash: hash,
      round_count: 0, action: "approved", already_approved: true };
  let classification: PreOptInClassification;
  try {
    observeAutoApproveLoad(o.config, o.store, o.now, o.env);
    classification = await classifyPreOptIn({ root: o.root, mainCheckout: o.config.mainCheckout, configSource: o.config.configSource, featureKey: o.ref.key,
      stage: gateStage, path, currentStages: o.config.workflow.auto_approve, roles: Object.keys(o.config.roles),
      events: o.store.gateEvents, env: o.env });
  } catch (error) {
    throw new GateError("pre_opt_in_classification", error instanceof Error ? error.message : String(error), { path });
  }
  let initialEvents: GateEvent[];
  try { initialEvents = o.store.gateEvents.forGate(o.ref.key, gateStage, path); }
  catch (error) {
    if (classification.kind !== "normal") throw new GateError("pre_opt_in_classification", error instanceof Error ? error.message : String(error), { path });
    throw error;
  }
  const owner = randomUUID();
  let claimed = false;
  for (let i = 0; i < 18 && !claimed; i++) {
    claimed = o.store.gateEvents.claim({ key: o.ref.key, stage: gateStage, path, owner, now: o.now(), lease_ms: 30_000 });
    if (!claimed) await new Promise(resolve => setTimeout(resolve, Math.min(500, Math.round(25 * 1.5 ** i))));
  }
  if (!claimed) throw new GateError("store_busy", `Gate for ${path} is being advanced by another controller; retry.`, { path });
  try {
    let events = o.store.gateEvents.forGate(o.ref.key, gateStage, path);
    const base = (): Envelope => ({ feature_key: o.ref.key, stage: gateStage, path, revision_hash: hash,
      round_count: events.filter(e => e.type === "round").length });
    const refresh = () => { events = o.store.gateEvents.forGate(o.ref.key, gateStage, path); repairAudit(file, events); };
    repairAudit(file, events);
    const human = latest(events, "human_verdict");
    const humanPath = latest(events, "human_path");
    const preOptInHumanPath = humanPath && eventData(humanPath).source === "pre-opt-in ask";
    let rounds = events.filter(e => e.type === "round");
    let lastRound = rounds.at(-1);
    const pending = events.filter(e => e.type === "attempt_reserved").findLast(e =>
      !events.some(done => done.type === "round" && eventData(done).round_number === eventData(e).round_number));
    const abandoned = pending && events.some(done => eventData(done).attempt_key === eventData(pending).attempt_key &&
      (done.type === "attempt_abandoned" || (done.type === "attempt_failed" && eventData(done).stale === true)));
    const unresolvedAttempt = pending && !abandoned;
    const hasRound = rounds.length > 0;
    if (!latest(events, "escalation") && (!humanPath || preOptInHumanPath) && !unresolvedAttempt && !hasRound &&
        classification.kind === "pre_opt_in" &&
        !(human && eventData(human).verdict === "approve" && eventData(human).revision_hash === hash))
      return { ...base(), action: "pre_opt_in_ask", entry_reason: "pre-opt-in ask", ready_at: classification.readyAt, opted_in_at: classification.optedInAt };
    if (human || humanPath) {
      const verdict = human && eventData(human);
      if (verdict?.verdict === "approve" && verdict.revision_hash === hash) return { ...base(), action: "approved" };
      if (humanPath || verdict?.verdict === "changes-requested" || verdict?.verdict === "changes_requested")
        return { ...base(), action: "human_path", entry_reason: string(eventData(humanPath ?? human!).reason) || "Human decision required." };
    }
    if (pending && !abandoned) {
      const reservation = eventData(pending);
      const key = string(reservation.attempt_key);
      const run = o.store.listRuns({ tags: { gate_attempt: key } }).find(r => r.checkout === o.root);
      const recordedFailure = events.find(e => e.type === "attempt_failed" && eventData(e).attempt_key === key);
      const alreadyFailed = !!recordedFailure;
      if (alreadyFailed && hash !== reservation.revision_hash) {
        append(o, gateStage, path, "attempt_abandoned", `abandoned-${key}`,
          { attempt_key: key, revision_hash: reservation.revision_hash });
        refresh();
        return { ...base(), action: "resubmit", previous_revision_hash: string(reservation.revision_hash),
          reason: "document_changed_during_review" };
      }
      if (run && !terminal.has(run.status) && !alreadyFailed) return { ...base(), action: "wait", critic_run_id: run.id };
      let launchFailed = false;
      if (!run && !alreadyFailed) {
        try {
          const launched = await o.dispatch({ role: "reviewer", brief: brief(o, gateStage, path, string(reservation.revision_hash)),
            tags: { reviews: string(reservation.author_run_id), gate_attempt: key }, cwd: o.root, worktree: false, detach: true });
          return { ...base(), action: "wait", critic_run_id: launched.run_id };
        } catch { launchFailed = true; }
      }
      if (run && run.status === "done" && run.report && !alreadyFailed) {
        const report = run.report as Data;
        const parsed = parseGateVerdict(report.result);
        const authorRuntime = runtime(o.store, string(reservation.author_run_id));
        const reviewRuntime = criticRuntime(o.store, run);
        if (parsed.complete && authorRuntime && reviewRuntime) {
          const verdict = parsed.verdict;
          const blocked = verdict.findings.some(f => f.blocking);
          append(o, gateStage, path, "round", `round-${reservation.round_number}`, {
            round_number: reservation.round_number, revision_hash: reservation.revision_hash, critic_run_id: run.id,
            author_run_id: reservation.author_run_id, findings: verdict.findings, strongest_objection: verdict.strongest_objection,
            same_runtime: authorRuntime === reviewRuntime, outcome: blocked ? "blocked" : "approve",
            attempts: roundAttempts(o, gateStage, path, Number(reservation.round_number), string(reservation.revision_hash), key),
          });
          refresh(); rounds = events.filter(e => e.type === "round"); lastRound = rounds.at(-1);
          if (hash !== reservation.revision_hash) return { ...base(), action: "resubmit", previous_revision_hash: string(reservation.revision_hash), reason: "document_changed_during_review" };
          if (rounds.length >= 3 && blocked) { const answer = escalation(o, gateStage, path, events, base()); refresh(); return answer; }
          return resultForRound(base(), eventData(lastRound!));
        }
      }
      const failed = recordedFailure ?? append(o, gateStage, path, "attempt_failed", `failed-${key}`, {
        ...reservation, failure_reason: run ? `Critic ${run.id} returned incomplete report or runtime evidence.` :
          launchFailed ? "Critic launch failed." : "Critic launch did not persist a run.",
        stale: hash !== reservation.revision_hash,
      });
      refresh();
      // A failed result belongs to its dispatched hash, but a changed document abandons the pair without consuming a round.
      if (hash !== reservation.revision_hash) return { ...base(), action: "resubmit",
        previous_revision_hash: string(reservation.revision_hash), reason: "document_changed_during_review" };
      const attemptNumber = Number(reservation.attempt_number);
      if (attemptNumber >= 2) {
        append(o, gateStage, path, "round", `round-${reservation.round_number}`, {
          round_number: reservation.round_number, revision_hash: reservation.revision_hash, critic_run_id: run?.id ?? "",
          outcome: "failed", findings: [], failure_reason: string(eventData(failed).failure_reason),
          attempts: roundAttempts(o, gateStage, path, Number(reservation.round_number), string(reservation.revision_hash)),
        });
        refresh(); rounds = events.filter(e => e.type === "round"); lastRound = rounds.at(-1);
        if (hash !== reservation.revision_hash) return { ...base(), action: "resubmit", previous_revision_hash: string(reservation.revision_hash), reason: "document_changed_during_review" };
        if (rounds.length >= 3) { const answer = escalation(o, gateStage, path, events, base()); refresh(); return answer; }
        return resultForRound(base(), eventData(lastRound!));
      }
    }
    if (lastRound) {
      const data = eventData(lastRound);
      if (rounds.length >= 3 && data.outcome !== "approve") { const answer = escalation(o, gateStage, path, events, base()); refresh(); return answer; }
      if (data.revision_hash === hash) return resultForRound(base(), data);
    }
    const anchor = events.findLast(e => e.type === "round" || e.type === "attempt_reserved" || e.type === "author_revision");
    const previousHash = anchor && string(eventData(anchor).revision_hash);
    if (previousHash && previousHash !== hash) {
      append(o, gateStage, path, "author_revision", `revision-${previousHash}-${hash}`, {
        previous_revision_hash: previousHash, revision_hash: hash, author_revised: true,
      });
      refresh();
    }
    const prior = events.filter(e => e.type === "attempt_reserved").findLast(e =>
      Number(eventData(e).round_number) === rounds.length + 1 && eventData(e).revision_hash === hash &&
      !events.some(done => done.type === "attempt_failed" && eventData(done).attempt_key === eventData(e).attempt_key && eventData(done).stale === true));
    const attemptNumber = prior ? Number(eventData(prior).attempt_number) + 1 : 1;
    const authorId = o.authorRunId ?? string(prior && eventData(prior).author_run_id);
    const author = authorId && o.store.getRun(authorId);
    if (!author || author.checkout !== o.root) throw new GateError("missing_author_run", `${path} needs a concluded author run in this checkout.`, { path });
    if (author.status !== "done") throw new GateError("missing_author_run", `${path}: author run has not concluded in this checkout.`, { path });
    if (!events.some(e => e.type === "gate_start" && eventData(e).revision_hash === hash)) {
      recordGateStart({ root: o.root, env: o.env, ref: o.ref, path, store: o.store, now: o.now, hash });
      refresh();
    }
    const attemptKey = randomUUID();
    const slot = `round-${rounds.length + 1}-attempt-${attemptNumber}`;
    const uniqueKey = events.some(e => e.unique_key === slot) ? `${slot}-${attemptKey}` : slot;
    const reserved = append(o, gateStage, path, "attempt_reserved", uniqueKey, {
      attempt_key: attemptKey, author_run_id: authorId, revision_hash: hash, round_number: rounds.length + 1, attempt_number: attemptNumber,
    });
    refresh();
    try {
      const launched = await o.dispatch({ role: "reviewer", brief: brief(o, gateStage, path, hash),
        tags: { reviews: authorId, gate_attempt: string(eventData(reserved).attempt_key) }, cwd: o.root, worktree: false, detach: true });
      return { ...base(), action: "wait", critic_run_id: launched.run_id };
    } catch {
      const currentHash = revisionHash(readFileSync(file, "utf8"), path);
      const stale = currentHash !== hash;
      append(o, gateStage, path, "attempt_failed", `failed-${attemptKey}`, {
        attempt_key: attemptKey, round_number: rounds.length + 1, revision_hash: hash, failure_reason: "Critic launch failed.", stale,
      });
      refresh();
      if (stale) return { ...base(), revision_hash: currentHash, action: "resubmit", previous_revision_hash: hash,
        reason: "document_changed_during_review" };
      if (attemptNumber === 1) return stepAfterLaunchFailure(o, gateStage, path, hash, rounds.length + 1, authorId, base, refresh, events);
      append(o, gateStage, path, "round", `round-${rounds.length + 1}`, {
        round_number: rounds.length + 1, revision_hash: hash, outcome: "failed", findings: [], failure_reason: "Both critic launches failed.",
        attempts: roundAttempts(o, gateStage, path, rounds.length + 1, hash),
      });
      refresh();
      if (rounds.length + 1 >= 3) { const answer = escalation(o, gateStage, path, events, base()); refresh(); return answer; }
      return { ...base(), action: "revise", blocking_findings: [], failure_reason: "Both critic launches failed." };
    }
  } finally {
    o.store.gateEvents.releaseClaim({ key: o.ref.key, stage: gateStage, path, owner });
  }
}

async function stepAfterLaunchFailure(o: Input, stage: string, path: string, hash: string, round: number, authorId: string,
  base: () => Envelope, refresh: () => void, events: GateEvent[]): Promise<GateResult> {
  const key = randomUUID();
  const slot = `round-${round}-attempt-2`;
  const uniqueKey = events.some(e => e.unique_key === slot) ? `${slot}-${key}` : slot;
  const reserved = append(o, stage, path, "attempt_reserved", uniqueKey, {
    attempt_key: key, author_run_id: authorId, revision_hash: hash, round_number: round, attempt_number: 2,
  });
  refresh();
  try {
    const launched = await o.dispatch({ role: "reviewer", brief: brief(o, stage, path, hash),
      tags: { reviews: authorId, gate_attempt: string(eventData(reserved).attempt_key) }, cwd: o.root, worktree: false, detach: true });
    return { ...base(), action: "wait", critic_run_id: launched.run_id };
  } catch {
    const currentHash = revisionHash(readFileSync(join(o.root, path), "utf8"), path);
    const stale = currentHash !== hash;
    append(o, stage, path, "attempt_failed", `failed-${key}`, { attempt_key: key, round_number: round, revision_hash: hash,
      failure_reason: "Both critic launches failed.", stale });
    if (stale) {
      refresh();
      return { ...base(), revision_hash: currentHash, action: "resubmit", previous_revision_hash: hash,
        reason: "document_changed_during_review" };
    }
    append(o, stage, path, "round", `round-${round}`, { round_number: round, revision_hash: hash, outcome: "failed",
      findings: [], failure_reason: "Both critic launches failed.", attempts: roundAttempts(o, stage, path, round, hash) });
    refresh();
    return { ...base(), action: "revise", blocking_findings: [], failure_reason: "Both critic launches failed." };
  }
}

/** Record a person's decision only after escalation or an existing human path. */
export function recordHumanVerdict(o: { root: string; path: string; ref: FeatureRef; store: Store; now: () => number;
  verdict: "approve" | "changes-requested"; reason: string; preOptInClassification?: PreOptInClassification }): GateEvent {
  const path = normalize(o.path);
  const type = docType(path);
  const stage = type === "architecture" ? "hld" : type === "qa-plan" || type === "plan" ? type : null;
  if (!stage || !o.ref.folder || path !== normalize(join(o.ref.folder, `${type}.md`)))
    throw new GateError("unlisted_stage", `${path} is not a listed feature gate.`, { path });
  const hash = revisionHash(readFileSync(join(o.root, path), "utf8"), path);
  const events = o.store.gateEvents.forGate(o.ref.key, stage, path);
  const escalated = latest(events, "escalation");
  const humanPath = latest(events, "human_path");
  const criticHumanPath = humanPath && eventData(humanPath).source !== "pre-opt-in ask";
  const preOptInClassification = o.preOptInClassification?.kind === "pre_opt_in" ? o.preOptInClassification : undefined;
  const preOptIn = !escalated && !criticHumanPath ? preOptInClassification : undefined;
  if (!escalated && !humanPath && !preOptIn) throw new GateError("verdict_not_eligible", `${path} has not entered the human decision path.`, { path });
  if (o.verdict === "changes-requested" && !o.reason.trim())
    throw new GateError("verdict_not_eligible", `${path} needs a reason for requested changes.`, { path });
  const key = `human-verdict-${hash}-${o.verdict}-${events.filter(e => e.type === "human_verdict").length + 1}`;
  const event = append(o, stage, path, "human_verdict", key,
    { revision_hash: hash, verdict: o.verdict, reason: o.reason, source: escalated ? "escalated" : criticHumanPath ? "human_path" : preOptIn ? "pre-opt-in ask" : humanPath ? "human_path" : "escalated",
      ...(preOptIn ? { path_reason: "pre-opt-in ask", ready_at: preOptIn.readyAt, opted_in_at: preOptIn.optedInAt } : {}) });
  if (o.verdict === "changes-requested" && !humanPath) append(o, stage, path, "human_path", "human-path",
    { revision_hash: hash, reason: o.reason, ...(preOptIn ? { source: "pre-opt-in ask" } : {}) });
  repairAudit(join(o.root, path), o.store.gateEvents.forGate(o.ref.key, stage, path));
  return event;
}
