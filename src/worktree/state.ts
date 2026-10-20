import type { MuxName } from "../mux/mux.ts";
import type { Worktree } from "./worktree.ts";

export type WorktreeFinish = { commit: string | null; removed: boolean; kept_reason?: string };
export type WorktreeState = Worktree & { mux: MuxName; ref: unknown | null; finishing_at?: number; finished?: WorktreeFinish };
export type ReportWorktree = { branch: string; base: string; commit: string | null; removed: boolean; kept_reason?: string; path?: string; pending?: true };

export function reportWorktree(w: WorktreeState | undefined): ReportWorktree | null {
  if (w === undefined) return null;
  const { branch, base, finished } = w;
  if (finished === undefined) return { branch, base, commit: null, removed: false, pending: true };
  if (finished.removed) return { branch, base, commit: finished.commit, removed: true };
  return {
    branch, base, commit: finished.commit, removed: false,
    ...(finished.kept_reason === undefined ? {} : { kept_reason: finished.kept_reason }),
    path: w.path,
  };
}
