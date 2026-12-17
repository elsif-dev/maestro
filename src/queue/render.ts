import { redact } from "../bugreport/redact.ts";
import type { QueueStatus, StatusEntry } from "./ops.ts";

export type QueueHeader = { generation: number; driverId: string; runId: string; model: string; workspace: string; session: string; continuationOf?: string };
export type QueueState = { pr: number; branch: string; state: string; testedTree?: string; sha?: string; reason?: string };
export type QueueNotice =
  | { type: "recovery"; previousDriver?: string; reason?: string; requeued: number }
  | { type: "deadline"; runId: string; pr: number; continuationRunId: string }
  | { type: "continuation"; runId: string; pr: number }
  | { type: "queue_empty" };
export type QueueRenderOptions = { header?: QueueHeader; states?: QueueState[]; notices?: QueueNotice[] };

const emptyRedactionContext = { env: {}, projectRoot: "", home: "" };
export function redactQueueText(value: string): string {
  return redactQueueLine(value).replace(/\b[A-Fa-f0-9]{64}\b/g, "<redacted>");
}
export function redactQueueLine(value: string): string {
  return redact(value, emptyRedactionContext)
    .replace(/\b(?:MAESTRO_RUN_TOKEN|MAESTRO_API_TOKEN)\s*[=:]\s*[^\s,;]+/gi, match => `${match.slice(0, match.search(/[=:]/))}=<redacted>`)
    .replace(/[\r\n\t]+/g, " ");
}

export function formatEtaHint(etaS: number): string {
  if (etaS === 0) return "(~0s)";
  const hours = Math.floor(etaS / 3600);
  const minutes = Math.floor((etaS % 3600) / 60);
  const seconds = etaS % 60;
  const parts = [hours !== 0 ? `${hours}h` : "", minutes !== 0 ? `${minutes}m` : "", seconds !== 0 ? `${seconds}s` : ""].filter(Boolean);
  return `(~${parts.join(" ")})`;
}

function statusEntryLine(entry: StatusEntry): string {
  const detail = entry.merge_sha ? `: merge_sha=${redactQueueLine(entry.merge_sha)}`
    : entry.reason ? `: ${redactQueueLine(entry.reason)}`
      : entry.batch_activity ? `: ${redactQueueLine(entry.batch_activity)}` : "";
  const label = `#${entry.pr} ${entry.state}${detail}`;
  const batch = entry.batch_id ? `${detail ? "  " : " ".repeat(Math.max(2, 33 - label.length))}batch_id=${redactQueueLine(entry.batch_id)}` : "";
  const progress = entry.batch_progress ? `  (${entry.batch_progress.member_index} of ${entry.batch_progress.total})` : "";
  const eta = entry.position !== undefined && entry.eta_s !== undefined
    ? `  position=${entry.position}  eta_s=${entry.eta_s} ${formatEtaHint(entry.eta_s)}` : "";
  const nextStep = entry.next_step ? `  next_step=${redactQueueLine(entry.next_step)}` : "";
  return `${label}${batch}${progress}${eta}${nextStep}`;
}

export function renderQueueStatus(out: QueueStatus): string {
  const driverReason = "reason" in out.driver ? out.driver.reason : undefined;
  const lines = [`driver: ${out.driver.state}${driverReason ? ` (${redactQueueLine(driverReason)})` : ""}${"next_step" in out.driver && out.driver.next_step ? `; ${redactQueueLine(out.driver.next_step)}` : ""}`];
  lines.push(...out.entries.map(statusEntryLine));
  if (out.entries.some(entry => entry.batch_activity === "restacked on external main tree; new QA required")) {
    lines.push("No member was bounced. No further merge until the new batch QA is green.");
  } else if (out.entries.some(entry => entry.state === "bounced" && entry.batch_id)
    && out.entries.some(entry => entry.batch_activity?.includes("removal; new QA required"))) {
    const bounced = out.entries.find(entry => entry.state === "bounced" && entry.batch_id)!;
    lines.push(`Only PR #${bounced.pr} was bounced. Remaining members are being retested.`);
  }
  if (out.incident) {
    const incident = out.incident;
    lines.push(`TREE MISMATCH: batch=${redactQueueLine(incident.batch_id)} landed_pr=${incident.landed_pr} merge_sha=${redactQueueLine(incident.merge_sha)}`);
    lines.push(`expected_tree=${redactQueueLine(incident.expected_tree)}`);
    lines.push(`actual_tree=${incident.actual_tree === null ? "unknown" : redactQueueLine(incident.actual_tree)}`);
    lines.push("DRAIN STOPPED: no further merges or automatic restack.");
    const nextStep = redactQueueLine(incident.next_step);
    lines.push(`NEXT STEP: ${nextStep}${/[.!?]$/.test(nextStep) ? "" : "."}`);
  }
  return lines.join("\n") + "\n";
}
function clean(value: string): string { return redactQueueText(value); }
function compact(value: string, max = 96): string {
  const safe = clean(value);
  if ([...safe].length <= max) return safe;
  const summary = safe.match(/…\(\d+ more\)$/)?.[0];
  if (summary) return [...safe].slice(0, max - [...summary].length - 1).join("") + "…" + summary;
  return [...safe].slice(0, max - 1).join("") + "…";
}
function resultText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(part => typeof part?.text === "string" ? part.text : "").filter(Boolean).join(" ");
  return value === undefined ? "" : JSON.stringify(value);
}
function pathsSummary(value: string): string {
  const paths = value.match(/[\w./-]+\.(?:tsx?|jsx?|json|md|lock)\b/g) ?? [];
  if (paths.length < 3) return value;
  let prefix = paths.slice(0, 2).join(", ");
  if (prefix.length > 58) prefix = prefix.slice(0, 57) + "…";
  const first = value.indexOf(paths[0]!);
  const last = value.lastIndexOf(paths.at(-1)!);
  if (first < 0 || last < first) return value;
  return value.slice(0, first) + `${prefix}, …(${paths.length - 2} more)` + value.slice(last + paths.at(-1)!.length);
}

type PendingCall = { name: string; input: Record<string, any>; content?: string };
const MAX_PENDING_EVENTS = 128;
function boundedSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_PENDING_EVENTS) map.delete(map.keys().next().value!);
}

export function createQueueEventRenderer() {
  const calls = new Map<string, PendingCall>();
  const dispatches = new Map<string, string>();
  let attempt = 0;
  const push = (jsonl: string): string[] => {
    const out: string[] = [];
    for (const line of jsonl.split(/\r?\n/).filter(Boolean)) {
      let event: Record<string, any>;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event || typeof event !== "object") continue;
      if (event.type === "system" && event.subtype === "init") {
        attempt++;
        if (attempt > 1) out.push(`  · attempt ${attempt}`);
      } else if (event.type === "assistant") {
        for (const block of event.message?.content ?? []) {
          if (block.type === "tool_use" && typeof block.id === "string") boundedSet(calls, block.id, { name: block.name ?? "", input: block.input ?? {}, content: block.content });
        }
      } else if (event.type === "user") {
        for (const block of event.message?.content ?? []) {
          if (block.type !== "tool_result") continue;
          const call = calls.get(block.tool_use_id);
          calls.delete(block.tool_use_id);
          if (!call) continue;
          const value = clean(resultText(block.content));
          const name = call.name.replace(/^mcp__maestro__/, "");
          let summary = "";
          if (call.name === "Bash") {
            const command = String(call.input.command ?? "");
            const git = command.match(/git\s+-C\s+(\S+)\s+(fetch(?:\s+\S+)*|merge(?:\s+\S+)*|add(?:\s+\S+)*|commit(?:\s+\S+)*|reset\s+--hard(?:\s+\S+)*|push(?:\s+\S+)*|merge\s+--abort)/);
            if (git) summary = `git -C ${git[1]} ${git[2]} → ${value.includes("conflict") ? `conflict in ${value.replace(/^.*?conflict(?:s)? in /i, "")}` : value.match(/Already up to date/i) ? "up to date" : value.match(/conflict/i) ? value : value.includes("error:") ? "failed" : "clean"}`;
          } else if (name === "dispatch") {
            const runId = value.match(/run_id["']?\s*[:=]\s*["']?([\w-]+)/)?.[1] ?? value.match(/\b(run_[\w-]+)/)?.[1];
            const tier = value.match(/tier["']?\s*[:=]\s*["']([^"']+)/)?.[1];
            if (runId) boundedSet(dispatches, runId, `dispatched ${String(call.input.role ?? "child")} ${runId}${tier ? ` (${tier})` : ""}`);
          } else if (name === "wait") {
            const runId = String(call.input.run_id ?? call.input.ids?.[0] ?? "");
            const outcome = value.match(/passed[^\n]*/i)?.[0] ?? value.match(/failed[^\n]*/i)?.[0] ?? value.match(/approved|approve|changes requested/i)?.[0] ?? value;
            if (runId) summary = `${dispatches.get(runId) ? `${dispatches.get(runId)} → ` : `${runId} → `}${outcome}`;
            if (runId) dispatches.delete(runId);
          } else if (name === "pr_watch") {
            const verdict = /\bgreen\b/i.test(value) ? "green" : /\bno_checks\b/i.test(value) ? "no_checks" : "red";
            summary = `pr_watch checks → ${verdict}`;
          } else if (name === "pr_merge") summary = `pr_merge → ${value.match(/merged(?: at)?\s+[\w-]+/i)?.[0] ?? value}`;
          const detail = call.content ?? call.input.content;
          if (typeof detail === "string" && /conflict/i.test(detail)) summary = summary ? `${summary}; ${pathsSummary(detail)}` : pathsSummary(detail);
          if (summary) out.push(`  · ${compact(pathsSummary(summary), 92)}`);
        }
      }
    }
    return out;
  };
  return { push, get pendingCount() { return calls.size + dispatches.size; } };
}

function eventLines(jsonl: string): string[] { return createQueueEventRenderer().push(jsonl); }

export function renderQueueTranscript(jsonl: string, options: QueueRenderOptions = {}): string {
  const lines: string[] = [];
  const header = options.header;
  if (header) lines.push(`[MAESTRO QUEUE] gen=${header.generation} driver=${clean(header.driverId)} run=${clean(header.runId)} model=${clean(header.model)} ws=${clean(header.workspace)} session=${clean(header.session)}${header.continuationOf ? ` (continuation of ${clean(header.continuationOf)})` : ""}`);
  lines.push(...eventLines(jsonl));
  for (const state of options.states ?? []) {
    const label = state.state.toUpperCase().replaceAll("-", "_");
    const detail = label === "MERGED" && state.sha ? `  sha=${state.sha}`
      : (label === "BOUNCED" || label === "FAILED") && state.reason ? `  reason=${state.reason}`
        : (label === "TESTING" || label === "REVIEWING") && state.testedTree ? `  tested_tree=${state.testedTree}` : "";
    lines.push(compact(`#${state.pr}  ${state.branch}  [${label}]${detail}`));
  }
  for (const notice of options.notices ?? []) {
    if (notice.type === "recovery") lines.push(`[RECOVERY] ${clean(notice.reason ?? `previous driver ${notice.previousDriver ?? "unknown"}`)}; requeued ${notice.requeued} in-flight entries`);
    else if (notice.type === "deadline") lines.push(`[DEADLINE] ${clean(notice.runId)} hit 120 min; requeued #${notice.pr}; starting continuation run ${clean(notice.continuationRunId)}`);
    else if (notice.type === "continuation") lines.push(`[CONTINUATION] ${clean(notice.runId)} picked up #${notice.pr} after the exit race`);
    else lines.push("[QUEUE EMPTY]  driver exiting");
  }
  return lines.join("\n");
}

