import type { Store } from "../store/store.ts";

export function pendingCount(o: { store: Store; checkout: string; now: number }): number {
  return o.store.uxAnnotations.stampReminded(o.checkout, o.now);
}
