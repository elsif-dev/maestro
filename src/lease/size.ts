export const DEFAULT_LEASE_CPU_RATIO = 1.0;
export const DEFAULT_LEASE_RSS_BYTES = 1_073_741_824;

type Command = { kind: "setup" | "prepare" | "test"; command: string };
type HistorySample = { id: number; wallMs: number; cpuRatio: number; peakRssBytes: number };
type HistoryReader = (identity: { checkout: string; kind: Command["kind"]; command: string }) => HistorySample[];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

export function sizePrefix(commands: Command[], checkout: string, read: HistoryReader): {
  cpuRatio: number;
  rssBytes: number;
  commands: Command[];
} {
  const normalized = commands.map(({ kind, command }) => ({ kind, command: command.trim().replace(/\s+/g, " ") }));
  if (normalized.length === 0) return { cpuRatio: DEFAULT_LEASE_CPU_RATIO, rssBytes: DEFAULT_LEASE_RSS_BYTES, commands: normalized };

  let cpuRatio = 0;
  let rssBytes = 0;
  for (const command of normalized) {
    let rows: HistorySample[] = [];
    try {
      rows = [...read({ checkout, ...command })].sort((a, b) => b.id - a.id).slice(0, 10);
    } catch {
      // A history read failure is equivalent to having no usable history.
    }
    const ratio = rows.length < 3 ? DEFAULT_LEASE_CPU_RATIO : median(rows.map(row => row.cpuRatio));
    const memory = rows.length < 3 ? DEFAULT_LEASE_RSS_BYTES : Math.ceil(median(rows.map(row => row.peakRssBytes)));
    cpuRatio = Math.max(cpuRatio, ratio);
    rssBytes = Math.max(rssBytes, memory);
  }
  return { cpuRatio, rssBytes, commands: normalized };
}
