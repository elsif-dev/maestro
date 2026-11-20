import { homedir } from "node:os";
import { leaseDbPath } from "../config/home.ts";
import { bootId, procStart, readMounts } from "../runner/procs.ts";
import { realHostProbe, type HostProbe } from "../routing/probe.ts";
import type { Store } from "../store/store.ts";
import { profileKey } from "./command-key.ts";
import { recentSamples, type LeaseDeps } from "./db.ts";
import { PROFILE_MIN_SAMPLES } from "./profile.ts";
import type { HistoryReader } from "./size.ts";

export function productionLeaseDeps(env: Record<string, string>, now: () => number, hostProbe: HostProbe = realHostProbe()): { dbPath: string; leaseDeps: LeaseDeps } {
  return { dbPath: leaseDbPath(env, homedir), leaseDeps: { env, homedir, now, procStart, bootId, readMounts, hostProbe } };
}

/** Sizes a controller's commands from lease-db profiles, falling back to the project's command samples. */
export function controllerSizeReader(dbPath: string, leaseDeps: LeaseDeps, store: () => Store): HistoryReader {
  return identity => {
    if (identity.kind !== "explicit") return store().commandSamples.recent(identity.checkout, identity.kind, identity.command);
    const samples = recentSamples(dbPath, leaseDeps, identity.checkout, profileKey(identity.command));
    return samples.length >= PROFILE_MIN_SAMPLES
      ? samples.map(sample => ({ id: sample.id, wallMs: sample.wallMs, cpuRatio: sample.cpuRatio, peakRssBytes: sample.peakRssBytes }))
      : (["setup", "prepare", "test"] as const).flatMap(kind => store().commandSamples.recent(identity.checkout, kind, identity.command));
  };
}
