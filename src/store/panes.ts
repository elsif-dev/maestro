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
      const snapshotStartedAt = Date.now();
      // Multiplexer I/O is deliberately outside BEGIN IMMEDIATE.
      const live = await listLive();
      const liveByRef = new Map(live.map((pane) => [key(pane.ref), pane]));
      const decision = store.tx(() => {
        const rows = store.paneRows(mux);
        for (const row of rows) {
          if (row.ref !== null && row.claimed_at < snapshotStartedAt && !liveByRef.has(key(row.ref))) {
            store.deletePane(mux, row.ref);
          }
        }
        const reusable = rows.find((row) =>
          row.ref !== null && liveByRef.has(key(row.ref)) && store.getRun(row.run_id)?.concluded_at !== undefined,
        );
        if (reusable) {
          const pane = liveByRef.get(key(reusable.ref))!;
          store.putPane({ mux, ref: pane.ref, screen: pane.screen, run_id: runId, n, claimed_at: snapshotStartedAt });
          return { pane };
        }

        const occupancy = new Map<string, number>();
        for (const pane of live) occupancy.set(pane.screen, (occupancy.get(pane.screen) ?? 0) + 1);
        for (const row of store.paneRows(mux)) {
          if (row.ref === null) occupancy.set(row.screen, (occupancy.get(row.screen) ?? 0) + 1);
        }
        let screen = "workers";
        for (let i = 1; (occupancy.get(screen) ?? 0) >= 4; i++) screen = `workers-${i + 1}`;
        store.reservePane({ mux, screen, run_id: runId, n, claimed_at: snapshotStartedAt });
        return { screen };
      });
      if (decision.pane) return decision.pane;

      let created: LivePane;
      try {
        created = await create(decision.screen!);
        if (created.ref === null) throw new Error("created pane ref cannot be null");
      } catch (error) {
        store.tx(() => store.deletePaneReservation(mux, runId, n));
        throw error;
      }
      store.tx(() => store.completePane(mux, runId, n, created.ref, Date.now()));
      return { ...created, screen: decision.screen! };
    },
    release(mux, ref) { store.tx(() => store.deletePane(mux, ref)); },
  };
}
