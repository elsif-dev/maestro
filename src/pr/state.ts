import type { Store } from "../store/store.ts";
import { UsageError } from "../dispatch/launch.ts";
import { git } from "../worktree/worktree.ts";

export type PrState = {
  number: number;
  url: string;
  branch: string;
  base: string;
  rounds: number;
  reruns: Record<string, number>;
  rerun_at?: Record<string, number>;
  watched_head?: string;
  /** The controller's last watch run; its verdict decides whether the next push is a fix round. */
  watched_run?: string;
};

export function readPr(store: Store, worktree: string): PrState | undefined {
  const value = store.muxState.get("pr", worktree);
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value) as PrState;
  } catch {
    return undefined;
  }
}

export function writePr(store: Store, worktree: string, state: PrState): void {
  store.muxState.set("pr", worktree, JSON.stringify(state));
}

export function worktreeOf(cwd: string, env: Record<string, string>): string {
  try {
    return git(cwd, env, "rev-parse", "--show-toplevel");
  } catch {
    throw new UsageError("not in a git checkout");
  }
}
