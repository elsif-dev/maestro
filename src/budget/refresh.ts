import type { BudgetSnapshot } from "./source.ts";
import type { Store } from "../store/store.ts";

export const REFRESH_TTL_MS = 60_000;

export type BudgetRefresher = {
  kick(runtimes: readonly string[], now: number): void;
  refresh(runtimes: readonly string[], now: number, o?: { grok?: "probe" | "skip"; persist?: boolean }): Promise<Map<string, BudgetSnapshot>>;
};

type Source = (now: number) => Promise<BudgetSnapshot | null>;

export function createBudgetRefresher(o: { store: Store; sources: Record<string, Source> }): BudgetRefresher {
  const lastAttempt = new Map<string, number>();
  const inFlight = new Map<string, Promise<BudgetSnapshot | undefined>>();
  const dryInFlight = new Map<string, Promise<BudgetSnapshot | undefined>>();
  const snapshots = () => new Map(o.store.budget.snapshots().map((s) => [s.runtime, s]));

  const run = (runtime: string, now: number, options: { grok?: "probe" | "skip"; persist?: boolean }): Promise<BudgetSnapshot | undefined> => {
    if (runtime === "grok" && options.grok === "skip") return Promise.resolve(undefined);
    const persist = options.persist !== false;
    const active = persist ? inFlight.get(runtime) : inFlight.get(runtime) ?? dryInFlight.get(runtime);
    if (active) return active;
    const snapshot = snapshots().get(runtime);
    if ((lastAttempt.has(runtime) && now - lastAttempt.get(runtime)! < REFRESH_TTL_MS) ||
        (snapshot !== undefined && now - snapshot.at < REFRESH_TTL_MS)) return Promise.resolve(undefined);
    const source = o.sources[runtime];
    if (!source) return Promise.resolve(undefined);
    const promise = Promise.resolve().then(() => source(now)).then((value) => {
      if (!value) return undefined;
      if (persist) o.store.budget.setSnapshot(value);
      return value;
    }).catch(() => undefined).finally(() => {
      if (persist) {
        lastAttempt.set(runtime, now);
        inFlight.delete(runtime);
      } else dryInFlight.delete(runtime);
    });
    if (persist) inFlight.set(runtime, promise);
    else dryInFlight.set(runtime, promise);
    return promise;
  };

  const refresh = async (runtimes: readonly string[], now: number, options: { grok?: "probe" | "skip"; persist?: boolean } = {}): Promise<Map<string, BudgetSnapshot>> => {
    const values = await Promise.all(runtimes.map((runtime) => run(runtime, now, options)));
    return new Map(runtimes.flatMap((runtime, i) => values[i] ? [[runtime, values[i]!]] : []));
  };
  return {
    kick(runtimes, now) {
      for (const runtime of runtimes) {
        try { void run(runtime, now, {}).catch(() => {}); }
        catch { /* telemetry must never block routing or attempt recording */ }
      }
    },
    refresh,
  };
}
