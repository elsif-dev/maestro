import type { Delivery, Message, Store } from "../store/store.ts";
import { pendingCount } from "../ux/annotations-count.ts";
import { expireOverdue, type Who } from "./inbox.ts";

export type Reminder = { text: string; blockStop: boolean };

type Pending = Delivery & { message: Message };

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Counts per label, in order of first appearance (deliveries come oldest first). */
function groups(pending: Pending[], label: (d: Pending) => string): string {
  const counts = new Map<string, number>();
  for (const d of pending) counts.set(label(d), (counts.get(label(d)) ?? 0) + 1);
  return [...counts].map(([l, n]) => plural(n, l)).join(", ");
}

function workerText(pending: Pending[]): string {
  return `Maestro: ${plural(pending.length, "unread message")} from your controller (${groups(pending, (d) => d.message.kind)}). Call the maestro \`inbox\` tool now.`;
}

function controllerText(pending: Pending[]): string {
  // The sender follows the pluralized kind: "2 notes from reviewer-def".
  const counts = new Map<string, { kind: string; sender: string; n: number }>();
  for (const d of pending) {
    const key = JSON.stringify([d.message.kind, d.message.sender]);
    const g = counts.get(key) ?? { kind: d.message.kind, sender: d.message.sender, n: 0 };
    g.n += 1;
    counts.set(key, g);
  }
  const parts = [...counts.values()].map((g) => `${plural(g.n, g.kind)} from ${g.sender}`).join(", ");
  return `Maestro: ${plural(pending.length, "pending message")} from your workers (${parts}). Call the maestro \`inbox\` tool, then \`answer\` any questions.`;
}

function pendingFor(store: Store, who: Who, checkout: string | undefined): Pending[] {
  if (who.kind === "worker") return store.deliveries({ recipient: who.runId, states: ["sent"] });
  if (checkout === undefined) return [];
  const all = [
    ...store.deliveries({ recipient: "controller", states: ["sent"] }),
    ...store.deliveries({ recipient: "controller", kind: "question", states: ["delivered"] }),
  ].sort((a, b) => a.message.created_at - b.message.created_at || a.message.id.localeCompare(b.message.id));
  const mine = new Map<string, boolean>();
  return all.filter((d) => {
    const scope = d.message.run_scope;
    if (!mine.has(scope)) mine.set(scope, store.getRun(scope)?.checkout === checkout);
    return mine.get(scope);
  });
}

/**
 * What an inbox hook should tell `who`, or undefined to stay silent. PostToolUse and
 * UserPromptSubmit remind once per new message or controller UI annotation and stamp
 * `reminded_at`; Stop (workers only) blocks while a fix-request or stop is unread and stamps nothing.
 */
export function pendingReminder(
  store: Store, who: Who, o: { now: number; checkout?: string; event: "PostToolUse" | "UserPromptSubmit" | "Stop" },
): Reminder | undefined {
  if (o.event === "Stop" && who.kind === "controller") return undefined;
  expireOverdue(store, o.now);
  return store.tx(() => {
    const pending = pendingFor(store, who, o.checkout);
    if (o.event === "Stop") {
      if (!pending.some((d) => d.message.kind === "fix-request" || d.message.kind === "stop")) return undefined;
      return { text: `${workerText(pending)} Do this before you finish.`, blockStop: true };
    }
    const newMessages = pending.some((d) => d.reminded_at === undefined);
    const newAnnotations = who.kind === "controller" && o.checkout !== undefined
      ? pendingCount({ store, checkout: o.checkout, now: o.now })
      : 0;
    if (!newMessages && newAnnotations === 0) return undefined;
    if (newMessages) {
      for (const d of pending) store.casDelivery(d.message_id, d.recipient, [d.state], { reminded_at: o.now });
    }
    const annotationText = `${plural(newAnnotations, "new UI annotation")}; call the maestro \`ux_annotations\` tool.`;
    const text = newMessages
      ? `${who.kind === "worker" ? workerText(pending) : controllerText(pending)}${newAnnotations > 0 ? ` ${annotationText}` : ""}`
      : `Maestro: ${annotationText}`;
    return { text, blockStop: false };
  });
}
