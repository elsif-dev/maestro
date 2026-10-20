import { execFileSync } from "node:child_process";
import type { Config } from "../config/schema.ts";
import { githubTracker } from "./github.ts";
import { repoFromRemote } from "./repo.ts";
import { TrackerError, type IssueTracker } from "./tracker.ts";

type Options = { env: Record<string, string>; bin?: string };

export function trackerFor(cfg: Config, o: Options): IssueTracker | null {
  if (cfg.issue_tracker?.kind === "none") return null;

  let repo = cfg.issue_tracker?.repo;
  if (!repo) {
    try {
      const origin = execFileSync("git", ["-C", cfg.mainCheckout, "remote", "get-url", "origin"], {
        env: o.env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      repo = repoFromRemote(origin.trim()) ?? undefined;
    } catch {
      // Missing origin is reported with the same actionable error as a non-GitHub origin.
    }
  }
  if (!repo) throw new TrackerError("no_repo", "set issue_tracker.repo in .maestro/config.yml (no GitHub origin remote)");
  return githubTracker({ repo, env: o.env, bin: o.bin });
}

export function requireTracker(cfg: Config, o: Options): IssueTracker {
  const tracker = trackerFor(cfg, o);
  if (!tracker) throw new TrackerError("off", "issue tracking is off (issue_tracker.kind: none)");
  return tracker;
}
