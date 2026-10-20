import type { Config } from "../config/schema.ts";
import { UsageError } from "../dispatch/launch.ts";
import { repoFromRemote } from "../tracker/repo.ts";
import { git } from "../worktree/worktree.ts";

/** The GitHub `owner/name` for `worktree`: the configured repo, else its `origin` remote. */
export function resolveRepo(cfg: Config, worktree: string, env: Record<string, string>): string {
  const repo = (cfg.issue_tracker?.kind === "github" ? cfg.issue_tracker.repo : undefined) ??
    repoFromRemote(git(worktree, env, "remote", "get-url", "origin")) ?? undefined;
  if (!repo) throw new UsageError("no GitHub origin remote");
  return repo;
}
