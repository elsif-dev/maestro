import type { Priority, Severity, TicketKind } from "./tracker.ts";

export const PRIORITIES: readonly { level: Priority; name: string; definition: string }[] = [
  { level: 0, name: "P0 Security", definition: "A security bug. Reserved for security bugs only." },
  { level: 1, name: "P1 Urgent", definition: "Fix next: a severe bug for most users, a flaky test, or a bug that blocks efficient development; or an urgent epic." },
  { level: 2, name: "P2 Normal", definition: "Planned work: a real bug with limited reach; or a normal epic." },
  { level: 3, name: "P3 Low", definition: "When convenient: a minor bug; or a low-priority epic." },
];

export const SECURITY_LABEL = "security";
export const PRIORITY_KINDS: readonly TicketKind[] = ["epic", "bug"];
export type Reach = "most" | "some";

export function priorityLabel(p: Priority): string {
  return `priority:${p}`;
}

export function parsePriority(labels: string[]): Priority | null {
  for (const label of labels) {
    const match = /^priority:([0-3])$/i.exec(label);
    if (match) return Number(match[1]) as Priority;
  }
  return null;
}

export function bugPriority(i: { security: boolean; devBlocking: boolean; severity: Severity; reach: Reach }): Priority {
  if (i.security) return 0;
  if (i.devBlocking) return 1;
  const matrix = [[1, 1], [1, 2], [2, 3], [3, 3]] as const;
  return matrix[i.severity][i.reach === "most" ? 0 : 1];
}
