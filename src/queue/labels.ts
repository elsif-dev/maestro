import { prClient } from "../pr/github-pr.ts";
import type { QueueEntry, QueueState } from "../store/store.ts";
import { ACTIVE } from "./queue.ts";

export const QUEUED = "merge-queue";
export const ON_DECK = "merge-queue:on-deck";

export type LabelClient = Pick<ReturnType<typeof prClient>, "ensureLabel" | "addLabels" | "removeLabel" | "labels">;

const definitions = [
  { name: QUEUED, color: "0e8a16", description: "Waiting in the Maestro merge queue" },
  { name: ON_DECK, color: "fbca04", description: "Currently being integrated by the Maestro merge queue" },
];

function warning(name: string, pr: number, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `label ${name} on #${pr}: ${message.split(/\r?\n/, 1)[0]}`;
}

async function attempt(warnings: string[], name: string, pr: number, action: () => Promise<void>): Promise<void> {
  try { await action(); } catch (error) { warnings.push(warning(name, pr, error)); }
}

export async function mirror(client: LabelClient, pr: number, state: QueueState): Promise<string[]> {
  const warnings: string[] = [];
  const desired = state === "queued" || state === "merged"
    ? [QUEUED]
    : ACTIVE.includes(state)
      ? [QUEUED, ON_DECK]
      : [];
  let current: string[];
  let labelsUnavailable = false;
  try {
    current = await client.labels(pr);
  } catch (error) {
    labelsUnavailable = true;
    warnings.push(warning(QUEUED, pr, error));
    current = [];
  }

  const desiredSet = new Set(desired);
  const currentSet = new Set(current);
  const add = desired.filter(label => !currentSet.has(label));
  const remove = definitions.map(label => label.name).filter(label => !desiredSet.has(label) && (labelsUnavailable || currentSet.has(label)));
  for (const label of definitions.filter(label => add.includes(label.name))) {
    await attempt(warnings, label.name, pr, () => client.ensureLabel(label.name, label.color, label.description));
  }
  if (add.length) await attempt(warnings, add[0]!, pr, () => client.addLabels(pr, add));
  for (const label of remove) await attempt(warnings, label, pr, () => client.removeLabel(pr, label));
  return warnings;
}

export async function reconcile(client: LabelClient, entries: QueueEntry[], labelled: number[]): Promise<string[]> {
  const warnings: string[] = [];
  const activePrs = new Set(entries.map(entry => entry.pr));
  for (const pr of labelled) {
    if (!activePrs.has(pr)) {
      for (const label of [QUEUED, ON_DECK]) await attempt(warnings, label, pr, () => client.removeLabel(pr, label));
    }
  }
  for (const entry of entries) warnings.push(...await mirror(client, entry.pr, entry.state));
  return warnings;
}
