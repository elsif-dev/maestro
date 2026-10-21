import type { Store } from "../store/store.ts";
import { toAnnotation, type Annotation } from "./annotations.ts";

/**
 * Formats a single annotation line for the follow command.
 * Exact format: `ux annotation #${seq} queued on ${url}: "${text first line, ≤120 chars}" (call ux_annotations)`
 */
export function followLine(a: Annotation): string {
  const firstLine = a.text.split("\n")[0]!;
  const truncated = firstLine.slice(0, 120);
  return `ux annotation #${a.seq} queued on ${a.url}: "${truncated}" (call ux_annotations)`;
}

export interface FollowOptions {
  store: Store;
  checkout: string;
  slug: string;
  write: (line: string) => void;
  pollMs: number;
  signal: AbortSignal;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Follows annotations for a slug, printing backlog then new queued rows.
 * Does not change state - delivery stays with ux_annotations.
 */
export async function follow(o: FollowOptions): Promise<void> {
  let lastSeq = 0;

  // Print backlog: all currently queued rows for this slug, oldest first
  const backlog = o.store.tx(() =>
    o.store.uxAnnotations
      .list({ checkout: o.checkout, slug: o.slug, states: ["queued"] })
      .map((row) => ({ ...row, state: "queued" as const }))
      .sort((a, b) => a.seq - b.seq)
  );

  for (const row of backlog) {
    if (o.signal.aborted) return;
    lastSeq = row.seq;
    const annotation = toAnnotation(row);
    o.write(followLine(annotation));
  }

  // Poll for new queued rows
  while (!o.signal.aborted) {
    await o.sleep(o.pollMs);
    if (o.signal.aborted) break;

    const newRows = o.store.tx(() =>
      o.store.uxAnnotations
        .list({ checkout: o.checkout, slug: o.slug, states: ["queued"] })
        .filter((row) => row.seq > lastSeq)
        .sort((a, b) => a.seq - b.seq)
    );

    for (const row of newRows) {
      if (o.signal.aborted) return;
      lastSeq = row.seq;
      const annotation = toAnnotation(row);
      o.write(followLine(annotation));
    }
  }
}
