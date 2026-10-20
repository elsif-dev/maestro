import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { repoFromRemote } from "../tracker/repo.ts";
import { trackerFor } from "../tracker/select.ts";
import { git, headOf } from "../worktree/worktree.ts";
import { prClient } from "./github-pr.ts";
import { readPr, worktreeOf, writePr } from "./state.ts";

type SavedWorktree = { issue?: string };

/** Pushes the current branch and opens or reuses its pull request. */
export async function prCreate(
  ctx: Ctx,
  o: { cwd: string; title: string; body: string; base?: string; draft?: boolean; bin?: string },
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

  const repo = (cfg.issue_tracker?.kind === "github" ? cfg.issue_tracker.repo : undefined) ??
    repoFromRemote(git(worktree, env, "remote", "get-url", "origin")) ?? undefined;
  if (!repo) throw new UsageError("no GitHub origin remote");

  const client = prClient({ repo, env, bin: o.bin });
  const base = o.base ?? (await client.defaultBranch());

  git(worktree, env, "fetch", "origin", base);
  const ahead = Number(git(worktree, env, "rev-list", "--count", `origin/${base}..HEAD`));
  if (ahead === 0) throw new UsageError(`no commits ahead of ${base}`);

  try {
    git(worktree, env, "push", "-u", "origin", branch);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const lines = message.split("\n").map((l) => l.trim()).filter(Boolean);
    // `git push`'s stderr leads with `To <url>`; the `[rejected]` summary is the line worth surfacing.
    const summary = lines.find((l) => l.includes("rejected")) ?? lines[0] ?? message;
    throw new UsageError(`push rejected: ${summary}`);
  }
  const head = headOf(worktree, env);
  const baseCommit = git(worktree, env, "rev-parse", `origin/${base}`);

  const raw = store.muxState.get("worktree", worktree);
  const saved: SavedWorktree | undefined = raw === undefined ? undefined : JSON.parse(raw);
  const issueRef = saved?.issue;

  let body = o.body;
  if (issueRef && !new RegExp(`^Closes ${issueRef}$`, "m").test(body)) {
    body = `${body}\n\nCloses ${issueRef}`;
  }

  const existing = await client.findOpen(branch);
  const created = existing === null;
  const pull = existing
    ? await client.update(existing.number, { title: o.title, body })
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
  });

  return { number: pull.number, url: pull.url, created, head };
}
