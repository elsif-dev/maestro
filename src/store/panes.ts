import type { Store } from "./store.ts";

export type LivePane = { ref: unknown; screen: string; createdAt: number };

export interface PaneRegistry {
  claim(
    mux: string,
    runId: string,
    n: number,
    listLive: () => Promise<LivePane[]>,
    create: (screen: string) => Promise<LivePane>,
    /** Hosts the attempt in the same live pane slot, without creating another pane. Omit when the mux cannot do that. */
    reuse?: (pane: LivePane) => Promise<LivePane>,
  ): Promise<LivePane>;
  release(mux: string, ref: unknown): void;
}

const key = (ref: unknown): string => JSON.stringify(ref);

type Decision = { reuse: LivePane } | { screen: string };

export function createPaneRegistry(store: Store): PaneRegistry {
  return {
    async claim(mux, runId, n, listLive, create, reuse) {
      const snapshotStartedAt = Date.now();
      // Multiplexer I/O is deliberately outside BEGIN IMMEDIATE.
      const live = await listLive();
      const liveByRef = new Map(live.map((pane) => [key(pane.ref), pane]));
      const decision = store.tx((): Decision => {
        const rows = store.paneRows(mux);
        for (const row of rows) {
          if (row.ref !== null && row.claimed_at < snapshotStartedAt && !liveByRef.has(key(row.ref))) {
            store.deletePane(mux, row.ref);
          }
        }
        if (reuse) {
          const reusable = rows.find((row) =>
            row.ref !== null && liveByRef.has(key(row.ref)) && store.getRun(row.run_id)?.concluded_at !== undefined,
          );
          if (reusable) {
            const pane = liveByRef.get(key(reusable.ref))!;
            // Claim the row now so a concurrent claimer never picks the same live pane; its
            // ref is updated below once the new attempt is actually running in it.
            store.putPane({ mux, ref: pane.ref, screen: pane.screen, run_id: runId, n, claimed_at: snapshotStartedAt });
            return { reuse: pane };
          }
        }

        const occupancy = new Map<string, Set<string>>();
        const reservations = new Map<string, number>();
        const addRef = (screen: string, ref: unknown): void => {
          let refs = occupancy.get(screen);
          if (!refs) { refs = new Set(); occupancy.set(screen, refs); }
          refs.add(key(ref));
        };
        for (const pane of live) addRef(pane.screen, pane.ref);
        for (const row of store.paneRows(mux)) {
          if (row.ref === null) reservations.set(row.screen, (reservations.get(row.screen) ?? 0) + 1);
          else addRef(row.screen, row.ref);
        }
        let screen = "workers";
        for (let i = 1; (occupancy.get(screen)?.size ?? 0) + (reservations.get(screen) ?? 0) >= 4; i++) {
          screen = `workers-${i + 1}`;
        }
        store.reservePane({ mux, screen, run_id: runId, n, claimed_at: snapshotStartedAt });
        return { screen };
      });

      if ("reuse" in decision) {
        const base = decision.reuse;
        try {
          const hosted = await reuse!(base);
          if (key(hosted.ref) !== key(base.ref)) {
            store.tx(() => {
              store.deletePane(mux, base.ref);
              store.putPane({ mux, ref: hosted.ref, screen: hosted.screen, run_id: runId, n, claimed_at: snapshotStartedAt });
            });
          }
          return hosted;
        } catch (error) {
          store.tx(() => store.deletePane(mux, base.ref));
          throw error;
        }
      }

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
