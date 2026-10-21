import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { assertSafeUxDir, UxError, uxPaths } from "./paths.ts";

export type Round = { round: number; at: string; kind: "snapshot" | "revert"; summary: string; from?: number; feedback_through: string | null };

function isRound(value: unknown): value is Round {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.round !== "number" || !Number.isInteger(v.round) || v.round < 0) return false;
  if (typeof v.at !== "string") return false;
  if (v.kind !== "snapshot" && v.kind !== "revert") return false;
  if (typeof v.summary !== "string") return false;
  if (v.feedback_through !== null && typeof v.feedback_through !== "string") return false;
  if (v.from !== undefined && typeof v.from !== "number") return false;
  return true;
}

export function readRounds(root: string, slug: string): Round[] {
  const paths = uxPaths(root, slug);
  if (!existsSync(paths.rounds)) return [];
  const rounds: Round[] = [];
  for (const line of readFileSync(paths.rounds, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRound(parsed)) rounds.push(parsed);
  }
  return rounds;
}

function appendRound(root: string, slug: string, round: Round): void {
  const paths = uxPaths(root, slug);
  appendFileSync(paths.rounds, `${JSON.stringify(round)}\n`, "utf8");
}

/** Throws before any copy or delete touches a path that could resolve outside the review folder. */
function assertNotSymlink(path: string, label: string): void {
  if (!existsSync(path)) return;
  if (lstatSync(path).isSymbolicLink()) throw new UxError(`refusing to use symlinked ${label}`);
}

function assertRealRoots(root: string, slug: string, paths: ReturnType<typeof uxPaths>): void {
  assertSafeUxDir(root, slug);
  assertNotSymlink(paths.dir, "review dir");
  assertNotSymlink(paths.mockups, "mockups");
  assertNotSymlink(paths.versions, "versions");
}

function copyTree(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    const st = lstatSync(from);
    if (st.isSymbolicLink()) throw new UxError(`refusing to copy symlink ${from}`);
    if (st.isDirectory()) {
      copyTree(from, to);
    } else {
      copyFileSync(from, to);
    }
  }
}

function copyMockupsToVersion(root: string, slug: string, n: number): void {
  const paths = uxPaths(root, slug);
  assertRealRoots(root, slug, paths);
  const tmp = join(paths.versions, `.v${n}.tmp`);
  const final = join(paths.versions, `v${n}`);
  rmSync(tmp, { recursive: true, force: true });
  try {
    copyTree(paths.mockups, tmp);
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
  renameSync(tmp, final);
}

function replaceMockupsFromVersion(root: string, slug: string, n: number): void {
  const paths = uxPaths(root, slug);
  assertRealRoots(root, slug, paths);
  const source = join(paths.versions, `v${n}`);
  assertNotSymlink(source, `version v${n}`);
  rmSync(paths.mockups, { recursive: true, force: true });
  copyTree(source, paths.mockups);
}

function nextRound(rounds: Round[]): number {
  return rounds.length === 0 ? 0 : Math.max(...rounds.map((r) => r.round)) + 1;
}

/** The feedback cursor only ever moves forward: a missing or older given value keeps the previous round's cursor. */
function laterCursor(previous: string | null, given: string | null | undefined): string | null {
  if (given === undefined || given === null) return previous;
  if (previous === null || given > previous) return given;
  return previous;
}

export function snapshot(root: string, slug: string, o: { summary: string; feedbackThrough?: string | null; now: () => number }): Round {
  const rounds = readRounds(root, slug);
  const n = nextRound(rounds);
  copyMockupsToVersion(root, slug, n);
  const previous = rounds.length > 0 ? rounds[rounds.length - 1]!.feedback_through : null;
  const feedback_through = laterCursor(previous, o.feedbackThrough);
  const round: Round = { round: n, at: new Date(o.now()).toISOString(), kind: "snapshot", summary: o.summary, feedback_through };
  appendRound(root, slug, round);
  return round;
}

export function revert(root: string, slug: string, n: number, o: { now: () => number }): Round {
  const paths = uxPaths(root, slug);
  assertRealRoots(root, slug, paths);
  const target = join(paths.versions, `v${n}`);
  if (!existsSync(target)) throw new UxError(`no version v${n}`);
  assertNotSymlink(target, `version v${n}`);
  snapshot(root, slug, { summary: `before revert to v${n}`, now: o.now });
  replaceMockupsFromVersion(root, slug, n);
  const rounds = readRounds(root, slug);
  const round: Round = { round: nextRound(rounds), at: new Date(o.now()).toISOString(), kind: "revert", summary: `revert to v${n}`, from: n, feedback_through: rounds[rounds.length - 1]!.feedback_through };
  appendRound(root, slug, round);
  return round;
}
