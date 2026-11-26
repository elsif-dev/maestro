export type ProbeSnapshot = {
  load1: number | null;
  freeMemBytes: number | null;
  cpuPressure?: number | null;
  cpuBusy?: number | null;
  cores?: number | null;
};

type HostProbe = {
  load1: () => number | null;
  freeMemBytes: () => number | null;
  cores: () => number;
  cpuPressure?: () => number | null;
  cpuBusy?: () => number | null;
};

export const PSI_LOW_THRESHOLD = 20;
export const PSI_VETO_THRESHOLD = 50;

export type QueueReason = "insufficient cpu headroom" | "insufficient memory" | "lease threshold unknown";

function hasCpuHeadroom(
  snapshot: ProbeSnapshot,
  threshold: number,
  granted: readonly { width: number }[],
  request: { width: number },
): boolean {
  let cpuBusy = snapshot.load1 ?? 0;
  const pressure = snapshot.cpuPressure;
  if (pressure != null && pressure >= PSI_VETO_THRESHOLD) return false;
  if (snapshot.cpuBusy != null) cpuBusy = snapshot.cpuBusy;
  else if (pressure != null && snapshot.cores != null && pressure <= PSI_LOW_THRESHOLD) cpuBusy = (pressure / 100) * snapshot.cores;
  const reservedWidth = granted.reduce((total, lease) => total + lease.width, 0);
  return Math.max(cpuBusy, reservedWidth) + request.width <= threshold;
}

export function admits(
  snapshot: ProbeSnapshot,
  threshold: number,
  granted: readonly { width: number }[],
  request: { width: number; rssBytes: number },
): boolean {
  if (!hasCpuHeadroom(snapshot, threshold, granted, request)) return false;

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

  const snapshot: ProbeSnapshot & { cores: number | null } = { load1, freeMemBytes, cores };
  if (typeof probe.cpuPressure === "function") {
    let cpuPressure: number | null = null;
    try {
      const value = probe.cpuPressure();
      if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100) cpuPressure = value;
    } catch {
      // A failed probe reading is unknown; the other readings remain usable.
    }
    snapshot.cpuPressure = cpuPressure;
  }
  if (typeof probe.cpuBusy === "function") {
    let cpuBusy: number | null = null;
    try {
      const value = probe.cpuBusy();
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) cpuBusy = value;
    } catch {
      // A failed probe reading is unknown; the other readings remain usable.
    }
    snapshot.cpuBusy = cpuBusy;
  }
  return snapshot;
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

export function queueReason(
  probe: HostProbe,
  override: number | undefined,
  granted: readonly { width: number }[],
  request: { width: number; rssBytes: number },
): QueueReason {
  const snapshot = readSnapshot(probe);
  const threshold = effectiveThreshold(override, snapshot.cores);
  if (threshold === undefined) return "lease threshold unknown";
  if (!hasCpuHeadroom(snapshot, threshold, granted, request)) return "insufficient cpu headroom";
  return "insufficient memory";
}
