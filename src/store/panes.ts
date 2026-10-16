import type { Store } from "./store.ts";

export type LivePane = { ref: unknown; screen: string; createdAt: number };

export interface PaneRegistry {
  claim(
    mux: string,
    runId: string,
    n: number,
    listLive: () => Promise<LivePane[]>,
    create: (screen: string) => Promise<LivePane>,
  ): Promise<LivePane>;
  release(mux: string, ref: unknown): void;
}

const key = (ref: unknown): string => JSON.stringify(ref);

export function createPaneRegistry(store: Store): PaneRegistry {
  return {
    async claim(mux, runId, n, listLive, create) {
      // Multiplexer I/O is deliberately outside BEGIN IMMEDIATE.
      const live = await listLive();
      const liveByRef = new Map(live.map((pane) => [key(pane.ref), pane]));
      const decision = store.tx(() => {
        const rows = store.paneRows(mux);
        for (const row of rows) if (!liveByRef.has(key(row.ref))) store.deletePane(mux, row.ref);
        const available = rows.filter((row) => liveByRef.has(key(row.ref)));
        const reusable = available.find((row) => store.getRun(row.run_id)?.concluded_at !== undefined);
        if (reusable) {
          const pane = liveByRef.get(key(reusable.ref))!;
          store.putPane({ mux, ref: pane.ref, screen: pane.screen, run_id: runId, n, claimed_at: pane.createdAt });
          return { pane };
        }
        const busyScreens = new Map<string, number>();
        for (const row of available) busyScreens.set(row.screen, (busyScreens.get(row.screen) ?? 0) + 1);
        let screen = "workers";
        for (let i = 1; (busyScreens.get(screen) ?? 0) >= 4; i++) screen = `workers-${i + 1}`;
        return { screen };
      });
      if (decision.pane) return decision.pane;

      const created = await create(decision.screen!);
      // Another process may have registered a reusable pane while create() ran.
      const currentPanes = await listLive();
      const outcome = store.tx(() => {
        const currentLive = new Map(currentPanes.map((pane) => [key(pane.ref), pane]));
        for (const row of store.paneRows(mux)) {
          if (!currentLive.has(key(row.ref))) store.deletePane(mux, row.ref);
        }
        const reusable = store.paneRows(mux).find((row) =>
          currentLive.has(key(row.ref)) && store.getRun(row.run_id)?.concluded_at !== undefined,
        );
        if (reusable) {
          const pane = currentLive.get(key(reusable.ref))!;
          store.putPane({ mux, ref: pane.ref, screen: pane.screen, run_id: runId, n, claimed_at: pane.createdAt });
          return pane;
        }
        store.putPane({ mux, ref: created.ref, screen: created.screen, run_id: runId, n, claimed_at: created.createdAt });
        return created;
      });
      return outcome;
    },
    release(mux, ref) { store.tx(() => store.deletePane(mux, ref)); },
  };
}
