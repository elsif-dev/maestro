import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeliveryState, MessageKind, Store } from "../store/store.ts";
import { InboxError } from "./tokens.ts";
import { frame } from "./framing.ts";

export { InboxError };

export type Who = { kind: "controller"; checkout: string } | { kind: "worker"; runId: string };

export const controllerRecipient = (checkout: string): string => `controller:${checkout}`;
const recipientForRun = (run: NonNullable<ReturnType<Store["getRun"]>>): string => controllerRecipient(run.controller ?? run.checkout);

export const BODY_MAX_BYTES = 16384;

const FILLER_BODIES = new Set([
  "test", "testing", "ping", "noop", "no op", "wait", "waiting", "sleep", "pause", "continue", "tbd", "todo",
]);

/** True when `body` is empty or filler a worker might send to stall, not a question for the controller (#166). */
export function fillerQuestion(body: string): boolean {
  const normalised = body.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (normalised.length === 0) return true;
  if (FILLER_BODIES.has(normalised)) return true;
  const words = normalised.split(" ");
  return words.length <= 3 && (words.includes("placeholder") || words[0] === "wait" || words[0] === "waiting");
}

const DEFAULT_DEADLINE_S = 1800;
const MAX_WAIT_MS = 50_000;
const POLL_MS = 200;

function senderOf(who: Who): string {
  return who.kind === "controller" ? "controller" : who.runId;
}

function newMessageId(): string {
  return `m_${randomBytes(6).toString("hex")}`;
}

/** Writes an oversized body to `<runsDir>/<id>.body.md`; the returned body is a stub naming the path. */
export function storeBody(id: string, body: string, runsDir: string): { body: string; body_path?: string } {
  if (Buffer.byteLength(body, "utf8") <= BODY_MAX_BYTES) return { body };
  const body_path = join(runsDir, `${id}.body.md`);
  writeFileSync(body_path, body, "utf8");
  return { body: `[body too large; full text at ${body_path}]`, body_path };
}

const OPEN_QUESTION_STATES: DeliveryState[] = ["sent", "delivered"];

/** Overdue question deliveries become 'expired'; a run with no other open question goes back to 'running'. */
export function expireOverdue(store: Store, now: number): void {
  const due = (): ReturnType<Store["deliveries"]> => store.deliveries({ kind: "question", states: OPEN_QUESTION_STATES }).filter((d) =>
    (d.message.deadline_at !== undefined && d.message.deadline_at < now) ||
    store.getRun(d.message.run_scope)?.concluded_at !== undefined);
  // Every wait poll calls this; take the write lock only when there is something to expire (#137).
  if (due().length === 0) return;
  store.tx(() => {
    const scopes = new Set<string>();
    for (const d of due()) {
      if (store.casDelivery(d.message_id, d.recipient, [d.state], { state: "expired" })) scopes.add(d.message.run_scope);
    }
    for (const runScope of scopes) {
      const stillOpen = store.deliveries({ run_scope: runScope, kind: "question", states: OPEN_QUESTION_STATES }).length > 0;
      if (!stillOpen) store.casRun(runScope, { status: "input_required" }, { status: "running" });
    }
  });
}

export function askQuestion(
  store: Store, who: Who, body: string, deadlineS: number | undefined, now: number, runsDir: string,
): { id: string } {
  expireOverdue(store, now);
  return store.tx(() => {
    const runId = who.kind === "worker" ? who.runId : "controller";
    const run = store.getRun(runId);
    if (!run) throw new InboxError(`inbox: unknown run ${runId}`);
    if (run.concluded_at !== undefined) throw new InboxError(`inbox: run ${runId} has concluded`);
    if (run.status === "waiting_lease" || run.deadline_at == null) throw new InboxError(`inbox: run ${runId} is not accepting questions before its lease starts`);
    const deadline_at = Math.min(now + (deadlineS ?? DEFAULT_DEADLINE_S) * 1000, run.deadline_at ?? Number.POSITIVE_INFINITY);
    const id = newMessageId();
    const { body: storedBody, body_path } = storeBody(id, body, runsDir);
    store.insertMessage(
      { id, kind: "question", run_scope: runId, sender: senderOf(who), recipient: recipientForRun(run),
        body: storedBody, body_path, deadline_at, created_at: now },
      [recipientForRun(run)],
    );
    const won = store.casRun(runId, { concluded_at: undefined }, { status: "input_required" });
    if (!won) throw new InboxError(`inbox: run ${runId} has concluded`);
    return { id };
  });
}

export type AskStatus =
  | { status: "answered"; id: string; answer: string }
  | { status: "pending"; id: string }
  | { status: "expired"; id: string };

export function askStatus(store: Store, who: Who, id: string, now: number): AskStatus {
  expireOverdue(store, now);
  return store.tx(() => {
    const msg = store.getMessage(id);
    if (!msg || msg.kind !== "question") return { status: "expired", id };
    if (who.kind === "worker" && msg.run_scope !== who.runId) {
      throw new InboxError(`inbox: question ${id} does not belong to run ${who.runId}`);
    }
    const delivery = store.deliveries({ recipient: msg.recipient, kind: "question" }).find((d) => d.message_id === id);
    if (!delivery || delivery.state === "expired") return { status: "expired", id };
    if (delivery.state === "answered") {
      const reply = store.deliveries({ recipient: msg.sender, kind: "answer" }).find((d) => d.message.reply_to === id);
      if (reply) store.casDelivery(reply.message_id, msg.sender, ["sent"], { state: "delivered", delivered_at: now });
      return { status: "answered", id, answer: reply?.message.body ?? "" };
    }
    return { status: "pending", id };
  });
}

/** Throws unless `id` names a question this caller may resume; an unknown id is a mistake, not an expiry (#353). */
export function requireQuestion(store: Store, who: Who, id: string): void {
  const msg = store.getMessage(id);
  if (!msg || msg.kind !== "question" || (who.kind === "worker" && msg.run_scope !== who.runId)) {
    throw new InboxError(`ask: no question with id ${id}; open a new question with body, and resume with the id ask returns.`);
  }
}

export function waitAnswer(
  store: Store, who: Who, id: string, now: () => number, maxMs = MAX_WAIT_MS, pollMs = POLL_MS, signal?: AbortSignal,
): Promise<AskStatus> {
  return new Promise((resolve) => {
    const start = now();
    let status = askStatus(store, who, id, now());
    if (status.status !== "pending") { resolve(status); return; }
    let lastVersion = store.dataVersion();
    let timer: NodeJS.Timeout | undefined;
    const finish = (s: AskStatus): void => {
      signal?.removeEventListener("abort", onAbort);
      resolve(s);
    };
    const onAbort = (): void => {
      if (timer) clearTimeout(timer);
      finish({ status: "pending", id });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const tick = (): void => {
      if (signal?.aborted) return;
      if (now() - start >= maxMs) {
        // One last re-read: the question's own deadline may have passed with no other write to notice it.
        finish(askStatus(store, who, id, now()));
        return;
      }
      timer = setTimeout(() => {
        if (signal?.aborted) return;
        const version = store.dataVersion();
        if (version !== lastVersion) {
          lastVersion = version;
          status = askStatus(store, who, id, now());
          if (status.status !== "pending") { finish(status); return; }
        }
        tick();
      }, pollMs);
    };
    tick();
  });
}

export function answer(store: Store, who: Who, questionId: string, body: string, now: number, runsDir: string): { id: string } {
  expireOverdue(store, now);
  return store.tx(() => {
    const question = store.getMessage(questionId);
    if (!question || question.kind !== "question") throw new InboxError(`inbox: question ${questionId} not found`);
    if (who.kind !== "controller") throw new InboxError(`inbox: question ${questionId} not found`);
    // A question addressed to another checkout's controller is not this controller's to answer.
    const recipient = controllerRecipient(who.checkout);
    const delivery = store.deliveries({ recipient, kind: "question" }).find((d) => d.message_id === questionId);
    if (!delivery) throw new InboxError(`inbox: question ${questionId} not found`);
    if (delivery.state === "expired") throw new InboxError(`inbox: question ${questionId} expired`);
    const won = store.casDelivery(questionId, recipient, ["sent", "delivered"], { state: "answered", answered_by: "controller" });
    if (!won) throw new InboxError(`inbox: question ${questionId} already answered`);
    const id = newMessageId();
    const { body: storedBody, body_path } = storeBody(id, body, runsDir);
    store.insertMessage(
      { id, kind: "answer", run_scope: question.run_scope, sender: "controller", recipient: question.sender,
        reply_to: questionId, body: storedBody, body_path, created_at: now },
      [question.sender],
    );
    const stillOpen = store.deliveries({ run_scope: question.run_scope, kind: "question", states: OPEN_QUESTION_STATES }).length > 0;
    if (!stillOpen) store.casRun(question.run_scope, { status: "input_required" }, { status: "running" });
    return { id };
  });
}

export function send(
  store: Store, from: Who, to: "controller" | string, kind: "note" | "fix-request" | "stop", body: string, now: number,
  runsDir: string,
): { id: string } {
  expireOverdue(store, now);
  return store.tx(() => {
    if (from.kind === "worker" && to !== "controller") {
      throw new InboxError("inbox: workers may only message their controller");
    }
    const runScope = from.kind === "worker" ? from.runId : to;
    let recipient = to;
    if (from.kind === "worker") {
      const run = store.getRun(from.runId);
      if (!run) throw new InboxError(`inbox: unknown run ${from.runId}`);
      recipient = recipientForRun(run);
    }
    if (from.kind === "controller") {
      const run = store.getRun(to);
      if (!run || run.concluded_at !== undefined) throw new InboxError(`inbox: unknown or concluded run ${to}`);
    }
    const id = newMessageId();
    const { body: storedBody, body_path } = storeBody(id, body, runsDir);
    store.insertMessage(
      { id, kind, run_scope: runScope, sender: senderOf(from), recipient, body: storedBody, body_path, created_at: now },
      [recipient],
    );
    return { id };
  });
}

export type InboxItem = {
  id: string; kind: MessageKind; from: string; body: string; reply_to?: string; framed: string; deadline_at?: number;
};

export function readInbox(store: Store, who: Who, now: number, opts: { all?: boolean; run?: string } = {}): InboxItem[] {
  expireOverdue(store, now);
  return store.tx(() => {
    const recipient = who.kind === "controller" ? controllerRecipient(who.checkout) : who.runId;
    let items: ReturnType<Store["deliveries"]>;
    if (opts.all) {
      items = store.deliveries({ recipient, states: ["sent", "delivered", "answered", "expired"] });
    } else {
      // Notes etc. disappear once delivered, but an unanswered question must stay visible
      // on every read until it is answered or expires: it is never simply "delivered" away.
      const sent = store.deliveries({ recipient, states: ["sent"] });
      const openQuestions = store.deliveries({ recipient, kind: "question", states: ["delivered"] });
      items = [...sent, ...openQuestions].sort((a, b) => a.message.created_at - b.message.created_at || a.message.id.localeCompare(b.message.id));
    }
    if (opts.run !== undefined) items = items.filter((d) => d.message.run_scope === opts.run);
    return items.map((d) => {
      if (d.state === "sent") store.casDelivery(d.message_id, recipient, ["sent"], { state: "delivered", delivered_at: now });
      const { message } = d;
      return {
        id: message.id, kind: message.kind, from: message.sender, body: message.body, reply_to: message.reply_to,
        framed: frame({ id: message.id, kind: message.kind, from: message.sender, body: message.body }),
        deadline_at: message.deadline_at,
      };
    });
  });
}

export type ControllerInboxItem = { id: string; kind: MessageKind; from: string; body: string; reply_to?: string; deadline_at?: number };

/** A controller-facing inbox: the framed body stands in for the raw one, like `wait.questions` and the worker inbox tool. */
export function presentInbox(items: InboxItem[]): ControllerInboxItem[] {
  return items.map(({ framed, body: _body, ...rest }) => ({ ...rest, body: framed }));
}

export type OpenQuestion = { id: string; run_id: string; role: string; body: string; deadline_at?: number };

export function openQuestions(store: Store, runIds: string[], now: number): OpenQuestion[] {
  expireOverdue(store, now);
  // Read-only, so no BEGIN IMMEDIATE: wait polls this every tick (#137).
  const result: OpenQuestion[] = [];
  for (const runId of runIds) {
    const run = store.getRun(runId);
    if (!run) continue;
    const open = store.deliveries({ run_scope: runId, kind: "question", states: OPEN_QUESTION_STATES });
    for (const d of open) result.push({ id: d.message.id, run_id: runId, role: run.role, body: d.message.body, deadline_at: d.message.deadline_at });
  }
  return result;
}
