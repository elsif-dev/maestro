export type ProbeSnapshot = { load1: number | null; freeMemBytes: number | null };

type HostProbe = {
  load1: () => number | null;
  freeMemBytes: () => number | null;
  cores: () => number;
};

export function admits(
  snapshot: ProbeSnapshot,
  threshold: number,
  granted: readonly { width: number }[],
  request: { width: number; rssBytes: number },
): boolean {
  const reservedWidth = granted.reduce((total, lease) => total + lease.width, 0);
  const cpuPasses = Math.max(snapshot.load1 ?? 0, reservedWidth) + request.width <= threshold;
  if (!cpuPasses) return false;

  if (request.rssBytes <= 0) return true;
  if (snapshot.freeMemBytes !== null) return snapshot.freeMemBytes >= request.rssBytes;
  return granted.length === 0;
}

export function readSnapshot(probe: HostProbe): ProbeSnapshot & { cores: number | null } {
  let load1: number | null = null;
  let freeMemBytes: number | null = null;
  let cores: number | null = null;

  try {
    const value = probe.load1();
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) load1 = value;
  } catch {
    // A failed probe reading is unknown; the other readings remain usable.
  }

  try {
    const value = probe.freeMemBytes();
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) freeMemBytes = value;
  } catch {
    // A failed probe reading is unknown; the other readings remain usable.
  }

  try {
    const value = probe.cores();
    if (typeof value === "number" && Number.isFinite(value) && value > 0) cores = value;
  } catch {
    // A failed probe reading is unknown; the other readings remain usable.
  }

  return { load1, freeMemBytes, cores };
}

export function effectiveThreshold(override: number | undefined, cores: number | null): number | undefined {
  if (typeof override === "number") return override;
  return cores === null ? undefined : 0.9 * cores;
}

export function admissionChoice(
  probe: HostProbe,
  override: number | undefined,
  granted: readonly { width: number }[],
  request: { width: number; rssBytes: number },
): "grant" | "queue" | "reject" {
  const snapshot = readSnapshot(probe);
  const threshold = effectiveThreshold(override, snapshot.cores);
  if (threshold === undefined) return "queue";
  if (request.width > threshold) return "reject";
  return admits(snapshot, threshold, granted, request) ? "grant" : "queue";
}
