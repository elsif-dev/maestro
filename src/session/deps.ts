import { UsageError, type Ctx } from "../dispatch/launch.ts";
import type { Multiplexer } from "../mux/mux.ts";
import { prClient } from "../pr/github-pr.ts";
import { resolveRepo } from "../pr/repo.ts";
import { ensureQueueDriver } from "../queue/driver.ts";
import { queueStatus, queueStop } from "../queue/ops.ts";
import { trackerFor } from "../tracker/select.ts";
import { TrackerError, type IssueTracker } from "../tracker/tracker.ts";
import { startWork } from "../worktree/manage.ts";
import { git, WorktreeError } from "../worktree/worktree.ts";
import { claudeConfigDir } from "../config/home.ts";
import { readClaudeSession, type ClaudeSession } from "./claude-session.ts";

export type SessionDeps = {
  mux: Multiplexer;
  tracker?: IssueTracker;
  prClient?: ReturnType<typeof prClient>;
  queueDriver: {
    status(): ReturnType<typeof queueStatus> | Promise<ReturnType<typeof queueStatus>>;
    resume(): ReturnType<typeof ensureQueueDriver>;
    stop(): ReturnType<typeof queueStop>;
  };
  startWork: typeof startWork;
  git: typeof git;
  clock: { now(): number; sleep(ms: number): Promise<void> };
  claudeConfigDir?: string;
  readClaudeSession?: (o: { configDir: string; pid: number; cwd?: string }) => Promise<ClaudeSession | undefined>;
};

export function buildDeps(ctx: Ctx): SessionDeps {
  let tracker: IssueTracker | undefined;
  try {
    tracker = trackerFor(ctx.cfg, { env: ctx.env }) ?? undefined;
  } catch (error) {
    if (!(error instanceof TrackerError && error.code === "no_repo")) throw error;
  }

  let client: ReturnType<typeof prClient> | undefined;
  try {
    client = prClient({ repo: resolveRepo(ctx.cfg, ctx.cfg.mainCheckout, ctx.env), env: ctx.env });
  } catch (error) {
    const noRemote = error instanceof WorktreeError && error.status === 2;
    if (!noRemote && !(error instanceof UsageError && error.message === "no GitHub origin remote")) throw error;
  }

  return {
    mux: ctx.mux, tracker, prClient: client,
    queueDriver: { status: () => queueStatus(ctx), resume: () => ensureQueueDriver(ctx, undefined, { resumeAborted: true }), stop: () => queueStop(ctx) },
    startWork,
    git, clock: { now: ctx.now, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) },
    claudeConfigDir: claudeConfigDir(ctx.env),
    readClaudeSession: ({ configDir, pid }) => readClaudeSession(configDir, pid),
  };
}
