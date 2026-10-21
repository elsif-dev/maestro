import type { Store, DeliveryState, MessageKind, Delivery } from "../store/store.ts";
import type { Who } from "./inbox.ts";
import { expireOverdue } from "./inbox.ts";

export type Reminder = { text: string; blockStop: boolean };

function pluralize(kind: MessageKind, count: number): string {
  return `${count} ${kind}${count === 1 ? "" : "s"}`;
}

function buildWorkerText(groups: Array<{ kind: MessageKind; count: number }>): string {
  const total = groups.reduce((sum, g) => sum + g.count, 0);
  const parts = groups.map((g) => pluralize(g.kind, g.count)).join(", ");
  return `Maestro: ${total} unread message${total === 1 ? "" : "s"} from your controller (${parts}). Call the maestro \`inbox\` tool now.`;
}

function buildControllerText(groups: Array<{ kind: MessageKind; sender: string; count: number }>): string {
  const total = groups.reduce((sum, g) => sum + g.count, 0);
  const parts = groups.map((g) => pluralize(g.kind, g.count) + ` from ${g.sender}`).join(", ");
  return `Maestro: ${total} pending message${total === 1 ? "" : "s"} from your workers (${parts}). Call the maestro \`inbox\` tool, then \`answer\` any questions.`;
}

function getPendingWorker(store: Store, runId: string): Array<Delivery & { message: { kind: MessageKind } }> {
  return store.deliveries({ recipient: runId, states: ["sent"] });
}

function getPendingController(store: Store, checkout: string | undefined): Array<Delivery & { message: { kind: MessageKind; sender: string; run_scope: string } }> {
  if (checkout === undefined) return [];
  const runs = store.listRuns({ tags: {} }).filter((r) => r.checkout === checkout);
  const runIds = new Set(runs.map((r) => r.id));
  // Controller pending: sent deliveries for all kinds, plus delivered questions
  const sent = store.deliveries({ recipient: "controller", states: ["sent"] });
  const deliveredQuestions = store.deliveries({ recipient: "controller", kind: "question", states: ["delivered"] });
  const all = [...sent, ...deliveredQuestions];
  return all.filter((d) => runIds.has(d.message.run_scope));
}

export function pendingReminder(
  store: Store,
  who: Who,
  o: { now: number; checkout?: string; event: "PostToolUse" | "UserPromptSubmit" | "Stop" }
): Reminder | undefined {
  expireOverdue(store, o.now);

  if (who.kind === "worker") {
    const pending = getPendingWorker(store, who.runId);
    if (o.event === "Stop") {
      const hasFixRequestOrStop = pending.some((d) => d.message.kind === "fix-request" || d.message.kind === "stop");
      if (!hasFixRequestOrStop) return undefined;
      const text = buildWorkerText(
        Object.entries(
          pending.reduce((acc, d) => {
            acc[d.message.kind] = (acc[d.message.kind] || 0) + 1;
            return acc;
          }, {} as Record<MessageKind, number>)
        ).map(([kind, count]) => ({ kind: kind as MessageKind, count }))
      );
      return { text: text + " Do this before you finish.", blockStop: true };
    }

    // PostToolUse or UserPromptSubmit
    const unreminded = pending.filter((d) => d.reminded_at === undefined);
    if (unreminded.length === 0) return undefined;

    // Stamp all pending deliveries with reminded_at
    store.tx(() => {
      for (const d of pending) {
        store.casDelivery(d.message_id, d.recipient, [d.state], { reminded_at: o.now });
      }
    });

    const groups = Object.entries(
      pending.reduce((acc, d) => {
        acc[d.message.kind] = (acc[d.message.kind] || 0) + 1;
        return acc;
      }, {} as Record<MessageKind, number>)
    ).map(([kind, count]) => ({ kind: kind as MessageKind, count }));

    return { text: buildWorkerText(groups), blockStop: false };
  } else {
    // Controller
    if (o.event === "Stop") return undefined;

    const pending = getPendingController(store, o.checkout);
    if (pending.length === 0) return undefined;

    // For controller, we consider a question "pending" if it's in sent or delivered state
    // and hasn't been reminded yet (reminded_at === undefined for sent, or for delivered questions)
    const unreminded = pending.filter((d) => {
      if (d.message.kind === "question") return d.reminded_at === undefined;
      return d.reminded_at === undefined;
    });
    if (unreminded.length === 0) return undefined;

    // Stamp all pending deliveries with reminded_at
    store.tx(() => {
      for (const d of pending) {
        store.casDelivery(d.message_id, d.recipient, [d.state], { reminded_at: o.now });
      }
    });

    const groups = Object.entries(
      pending.reduce((acc, d) => {
        const sender = d.message.sender ?? "";
        const key = `${d.message.kind}:${sender}`;
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      }, {} as Record<string, number>)
    ).map(([key, count]) => {
      const [kind, sender] = key.split(":");
      return { kind: kind as MessageKind, sender: sender ?? "", count };
    });

    return { text: buildControllerText(groups as Array<{ kind: MessageKind; sender: string; count: number }>), blockStop: false };
  }
}