import { PROFILE_MIN_SAMPLES } from "./profile.ts";

export const DEFAULT_LEASE_CPU_RATIO = 1.0;
export const DEFAULT_LEASE_RSS_BYTES = 1_073_741_824;
export const KIND_DEFAULTS = {
  suite: { width: 2, rssBytes: 2 * 1024 ** 3 },
  compile: { width: 2, rssBytes: 1.5 * 1024 ** 3 },
  file: { width: 1, rssBytes: 512 * 1024 ** 2 },
  install: { width: 1, rssBytes: 512 * 1024 ** 2 },
} as const;
export type ExplicitKind = keyof typeof KIND_DEFAULTS;

export type Command = { kind: "setup" | "prepare" | "test"; command: string };
export type HistorySample = { id: number; wallMs: number; cpuRatio: number; peakRssBytes: number };
export type HistoryReader = (identity: { checkout: string; kind: Command["kind"] | "explicit"; command: string }) => HistorySample[];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

function p90(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.9) - 1]!;
}

export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function recentHistory(rows: HistorySample[]): HistorySample[] {
  return [...rows].sort((a, b) => b.id - a.id).slice(0, 10);
}

function sizeRecent(recent: HistorySample[]): { width: number; rssBytes: number } {
  if (recent.length < 3) return { width: Math.max(1, Math.ceil(DEFAULT_LEASE_CPU_RATIO)), rssBytes: DEFAULT_LEASE_RSS_BYTES };
  return {
    width: Math.max(1, Math.ceil(median(recent.map(row => row.cpuRatio)))),
    rssBytes: Math.ceil(median(recent.map(row => row.peakRssBytes))),
  };
}

export function sizeExplicit(command: string, checkout: string, read: HistoryReader, kind?: ExplicitKind): {
  width: number;
  rssBytes: number;
  estDurationMs?: number;
  commands: [{ kind: "explicit"; command: string }];
} {
  const normalized = normalizeCommand(command);
  if (normalized.length === 0) throw new Error("empty command");
  const recent = recentHistory(read({ checkout, kind: "explicit", command: normalized }));
  const sized = recent.length >= PROFILE_MIN_SAMPLES
    ? {
        ...sizeRecent(recent),
        width: Math.max(1, Math.ceil(p90(recent.map(row => row.cpuRatio)))),
        estDurationMs: Math.round(median(recent.map(row => row.wallMs))),
      }
    : kind ? KIND_DEFAULTS[kind] : { width: Math.max(1, Math.ceil(DEFAULT_LEASE_CPU_RATIO)), rssBytes: DEFAULT_LEASE_RSS_BYTES };
  return { ...sized, commands: [{ kind: "explicit", command: normalized }] };
}

export function sizePrefix(commands: Command[], checkout: string, read: HistoryReader): {
  cpuRatio: number;
  rssBytes: number;
  commands: Command[];
} {
  const normalized = commands.map(({ kind, command }) => ({ kind, command: normalizeCommand(command) }));
  if (normalized.length === 0) return { cpuRatio: DEFAULT_LEASE_CPU_RATIO, rssBytes: DEFAULT_LEASE_RSS_BYTES, commands: normalized };

  let cpuRatio = 0;
  let rssBytes = 0;
  for (const command of normalized) {
    let rows: HistorySample[] = [];
    try {
      rows = read({ checkout, ...command });
    } catch {
      // Prefix admission treats unavailable history as no usable samples.
    }
    const recent = recentHistory(rows);
    const sized = sizeRecent(recent);
    cpuRatio = Math.max(cpuRatio, recent.length < 3 ? DEFAULT_LEASE_CPU_RATIO : median(recent.map(row => row.cpuRatio)));
    rssBytes = Math.max(rssBytes, sized.rssBytes);
  }
  return { cpuRatio, rssBytes, commands: normalized };
}
