import type { Severity } from "./tracker.ts";

export const SEVERITIES: readonly { level: Severity; name: string; definition: string }[] = [
  { level: 0, name: "Critical", definition: "Outage, data loss or corruption, a security exposure, or a core flow broken for most users; no workaround." },
  { level: 1, name: "Major", definition: "A major feature broken or badly degraded; no reasonable workaround." },
  { level: 2, name: "Moderate", definition: "A non-core feature broken, or a core one broken with a workaround; limited reach." },
  { level: 3, name: "Minor", definition: "Cosmetic, typo, small annoyance or edge case; no loss of function." },
];

export function severityLabel(s: Severity): string {
  return `severity:${s}`;
}

export function parseSeverity(labels: string[]): Severity | null {
  for (const label of labels) {
    const match = /^severity:([0-3])$/i.exec(label);
    if (match) return Number(match[1]) as Severity;
  }
  return null;
}
