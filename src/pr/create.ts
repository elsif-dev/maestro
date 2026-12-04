import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { featureAudit } from "../feature/audit.ts";
import { FeatureError } from "../feature/ref.ts";
import { refFor } from "../feature/surface.ts";
import { trackerFor } from "../tracker/select.ts";
import { git, gitAsync, headOf } from "../worktree/worktree.ts";
import { applyAgentGatesSection, validateAgentGatesMarkers } from "./agent-gates.ts";
import { prClient } from "./github-pr.ts";
import { resolveRepo } from "./repo.ts";
import { readPr, worktreeOf, writePr } from "./state.ts";

type SavedWorktree = { issue?: string };

/** Pushes the current branch and opens or reuses its pull request. */
export async function prCreate(
  ctx: Ctx,
  o: { cwd: string; title: string; body: string; base?: string; draft?: boolean; bin?: string; replace?: boolean; closes?: boolean },
): Promise<{ number: number; url: string; created: boolean; head: string }> {
  const { cfg, env, store } = ctx;
  const worktree = worktreeOf(o.cwd, env);

  const dirty = git(worktree, env, "status", "--porcelain")
    .split("\n")
    .filter(Boolean)
    .filter((line) => {
      const path = line.slice(3);
      return !cfg.worktree_links.some((p) => path === p || path.startsWith(`${p}/`));
    });
  if (dirty.length) throw new UsageError(`uncommitted changes in ${worktree}`);

  let branch: string;
  try {
    branch = git(worktree, env, "symbolic-ref", "--short", "HEAD");
  } catch {
    throw new UsageError("detached HEAD");
  }

  const repo = resolveRepo(cfg, worktree, env);

  const client = prClient({ repo, env, bin: o.bin });
  const base = o.base ?? (await client.defaultBranch());

  await gitAsync(worktree, env, "fetch", "origin", base);
  const ahead = Number(git(worktree, env, "rev-list", "--count", `origin/${base}..HEAD`));
  if (ahead === 0) throw new UsageError(`no commits ahead of ${base}`);

  try {
    await gitAsync(worktree, env, "push", "-u", "origin", branch);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const lines = message.split("\n").map((l) => l.trim()).filter(Boolean);
    // `git push`'s stderr leads with `To <url>`; the `[rejected]` summary is the line worth surfacing.
    const summary = lines.find((l) => l.includes("rejected")) ?? lines[0] ?? message;
    throw new UsageError(`push rejected: ${summary}`);
  }
  const head = headOf(worktree, env);
  const baseCommit = git(worktree, env, "rev-parse", `origin/${base}`);

  const existing = await client.findOpen(branch);

  const raw = store.muxState.get("worktree", worktree);
  const saved: SavedWorktree | undefined = raw === undefined ? undefined : JSON.parse(raw);
  const issueRef = saved?.issue;

  let audit: ReturnType<typeof featureAudit> = undefined;
  let unknownAudit = false;
  try {
    let ref: Awaited<ReturnType<typeof refFor>> | undefined;
    try {
      ref = await refFor(o.cwd, env);
    } catch (error) {
      if (!(error instanceof FeatureError && error.code === "not_found")) throw error;
      if (issueRef) {
        try {
          ref = await refFor(o.cwd, env, issueRef);
        } catch (fallbackError) {
          if (!(fallbackError instanceof FeatureError && fallbackError.code === "not_found")) throw fallbackError;
        }
      }
    }
    if (ref?.kind === "feature") audit = featureAudit(store, ref);
  } catch {
    unknownAudit = true;
    process.stderr.write("maestro: PR gate audit unavailable; preserving supplied body\n");
    validateAgentGatesMarkers(existing && !o.replace ? existing.body : o.body);
  }

  const sourceBody = existing && !o.replace ? existing.body : o.body;
  let body = unknownAudit ? sourceBody : applyAgentGatesSection(sourceBody, audit);
  const escapedIssueRef = issueRef?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alreadyCloses = issueRef !== undefined && new RegExp(`^Closes ${escapedIssueRef}$`, "m").test(body);
  const existingCloses = issueRef !== undefined && existing !== null && new RegExp(`^Closes ${escapedIssueRef}$`, "m").test(existing.body);
  const partialWork = issueRef !== undefined && new RegExp(`\\b(?:refs|part of)\\s+${escapedIssueRef}(?!\\d)`, "im").test(body);
  if (issueRef && o.closes !== false && !alreadyCloses && !partialWork && (!existing || existingCloses)) {
    body = `${body}\n\nCloses ${issueRef}`;
  }

  const created = existing === null;
  const pull = existing
    ? !o.replace
      ? body === existing.body ? existing : await client.update(existing.number, { body })
      : await client.update(existing.number, { title: o.title, body })
    : await client.create({ head: branch, base, title: o.title, body, ...(o.draft !== undefined ? { draft: o.draft } : {}) });

  if (created && issueRef) {
    const tracker = trackerFor(cfg, { env, bin: o.bin });
    await tracker?.comment(issueRef, `PR opened: ${pull.url}`);
  }

  const prior = readPr(store, worktree);
  writePr(store, worktree, {
    number: pull.number,
    url: pull.url,
    branch,
    base: baseCommit,
    rounds: created ? 0 : prior?.rounds ?? 0,
    reruns: created ? {} : prior?.reruns ?? {},
    ...(created ? {} : { watched_head: prior?.watched_head, watched_run: prior?.watched_run, rerun_at: prior?.rerun_at }),
  });

  return { number: pull.number, url: pull.url, created, head };
}
