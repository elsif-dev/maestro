import { existsSync, mkdirSync, readFileSync, watch } from "node:fs";
import { uxPaths } from "./paths.ts";
import { readRounds } from "./versions.ts";

export type FeedbackEntry = { at: string; page: string; text: string; selector?: string; snippet?: string; version?: string };

function isEntry(value: unknown): value is FeedbackEntry {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.at === "string" && typeof v.page === "string" && typeof v.text === "string";
}

/** The greatest `at` among `entries` (ISO-8601 strings compare lexicographically), or null when empty. */
export function newestAt(entries: FeedbackEntry[]): string | null {
  return entries.length === 0 ? null : entries.reduce((max, e) => (e.at > max ? e.at : max), entries[0]!.at);
}

export function pending(root: string, slug: string): { entries: FeedbackEntry[]; malformed: number } {
  const paths = uxPaths(root, slug);
  if (!existsSync(paths.feedback)) return { entries: [], malformed: 0 };
  const raw = readFileSync(paths.feedback, "utf8");
  const lines = raw.split("\n");
  lines.pop(); // trailing "\n" leaves "" here; an unterminated last line is dropped here too.

  const rounds = readRounds(root, slug);
  const cursor = rounds.length > 0 ? rounds[rounds.length - 1]!.feedback_through : null;

  const entries: FeedbackEntry[] = [];
  let malformed = 0;
  for (const line of lines) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformed++;
      continue;
    }
    if (!isEntry(parsed)) {
      malformed++;
      continue;
    }
    if (cursor === null || parsed.at > cursor) entries.push(parsed);
  }
  return { entries, malformed };
}

export function wait(root: string, slug: string, o: { timeoutMs: number }): Promise<{ entries: FeedbackEntry[]; malformed: number; timedOut: boolean }> {
  return new Promise((resolve) => {
    const immediate = pending(root, slug);
    if (immediate.entries.length > 0) {
      resolve({ ...immediate, timedOut: false });
      return;
    }

    const paths = uxPaths(root, slug);
    mkdirSync(paths.dir, { recursive: true });

    let done = false;
    // Declared before `finish` can possibly run (the afterWatch recheck below
    // can call finish() before the setTimeout below is reached), so finish()
    // never dereferences `timer` while it's still in the let/const TDZ.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { entries: FeedbackEntry[]; malformed: number }, timedOut: boolean) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      watcher.close();
      resolve({ ...result, timedOut });
    };

    const watcher = watch(paths.dir, () => {
      const result = pending(root, slug);
      if (result.entries.length > 0) finish(result, false);
    });

    // Closes the gap between the first pending() check above and the watcher
    // going live: an entry appended in between would otherwise sit unnoticed
    // until the timeout.
    const afterWatch = pending(root, slug);
    if (afterWatch.entries.length > 0) {
      finish(afterWatch, false);
      return;
    }

    timer = setTimeout(() => {
      const result = pending(root, slug);
      finish(result, result.entries.length === 0);
    }, o.timeoutMs);
  });
}
