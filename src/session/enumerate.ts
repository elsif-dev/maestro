import { resolve } from "node:path";
import type { Config } from "../config/schema.ts";
import { MuxUnavailable } from "../mux/mux.ts";
import type { Store } from "../store/store.ts";
import { namedWorktreePath } from "../worktree/worktree.ts";
import type { SessionDeps } from "./deps.ts";

export type SessionWorktree = {
  path: string;
  branch: string;
  issue?: string;
  status: "live" | "absent" | "unknown";
  eligible: boolean;
  reason?: "detached" | "not-named" | "no-record";
};

export async function listWorktrees(
  deps: SessionDeps, cfg: Config, env: Record<string, string>, store: Store,
): Promise<SessionWorktree[]> {
  const listing = deps.git(cfg.mainCheckout, env, "worktree", "list", "--porcelain");
  const worktrees: SessionWorktree[] = [];
  for (const block of listing.split(/\n\n+/)) {
    const lines = block.split("\n");
    const path = lines.find(line => line.startsWith("worktree "))?.slice("worktree ".length);
    if (!path || resolve(path) === resolve(cfg.mainCheckout)) continue;

    const branchRef = lines.find(line => line.startsWith("branch "))?.slice("branch ".length);
    const branch = branchRef?.startsWith("refs/heads/") ? branchRef.slice("refs/heads/".length) : "HEAD";
    const detached = lines.includes("detached") || branch === "HEAD";
    const raw = store.muxState.get("worktree", path);
    const saved = raw === undefined ? undefined : JSON.parse(raw) as { issue?: string };
    const reason = detached ? "detached"
      : resolve(path) !== resolve(namedWorktreePath(cfg.mainCheckout, branch)) ? "not-named"
      : saved === undefined ? "no-record" : undefined;

    let status: SessionWorktree["status"] = "unknown";
    try {
      status = (await deps.mux.findController?.({ cwd: path, label: "controller" }))?.state ?? "unknown";
    } catch (error) {
      if (!(error instanceof MuxUnavailable)) throw error;
    }
    worktrees.push({ path, branch, ...(saved?.issue ? { issue: saved.issue } : {}), status,
      eligible: reason === undefined, ...(reason ? { reason } : {}) });
  }
  return worktrees;
}
