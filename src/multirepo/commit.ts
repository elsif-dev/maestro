import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { stringify } from "yaml";
import { git } from "../worktree/worktree.ts";
import { ensureGitignored } from "./gitignore.ts";
import { readWorkspaceLink, removeWorkspaceLink, writeWorkspaceLink } from "./link.ts";
import { openWorkspaceMainStore } from "./store.ts";
import { WorkspaceConfigSchema, WorkspacePlanSchema } from "./schema.ts";
import { isValidGitMarker } from "./git-marker.ts";
import type { CommitResult, WorkspacePlan } from "./types.ts";

/** Walks up from `path` looking for a valid `.git` entry (directory or worktree file); returns
 * the first ancestor (inclusive) that has one, or `undefined` if none does. */
function findCheckoutRoot(path: string): string | undefined {
  let dir = resolve(path);
  while (true) {
    if (isValidGitMarker(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Resolves `path` for comparison: real-paths its deepest *existing* ancestor (so a symlinked
 * ancestor can't defeat the containment check below) and re-appends any remaining, not-yet-
 * existing segments literally, so a non-existent `docs/` under a real workspace still resolves
 * under that workspace's real path. A component that `lstat` finds but that doesn't itself
 * resolve (a dangling symlink) is reported instead of silently treated as missing, since
 * `existsSync` alone can't tell "no such entry" from "a symlink to nowhere" apart. */
function resolvedForCompare(path: string): { ok: true; path: string } | { ok: false; broken: string } {
  let dir = resolve(path);
  const remaining: string[] = [];
  while (true) {
    let lstat: ReturnType<typeof lstatSync> | undefined;
    try {
      lstat = lstatSync(dir);
    } catch {
      lstat = undefined;
    }
    if (lstat !== undefined) {
      if (lstat.isSymbolicLink() && !existsSync(dir)) return { ok: false, broken: dir };
      if (existsSync(dir)) break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    remaining.unshift(basename(dir));
    dir = parent;
  }
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    real = dir;
  }
  return { ok: true, path: remaining.length > 0 ? join(real, ...remaining) : real };
}

function isWithinOrEqual(child: string, root: string): boolean {
  if (child === root) return true;
  const rel = relative(root, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Resolves `path` to absolute and checks it is a valid docs home; never throws.
 *
 * When `workspaceRoot` is given and `path` is that root or inside it, it passes outright: the
 * workspace checkout is validated by its own caller (`commit()`'s `assertWorkspaceShape`, or the
 * CLI/MCP's own `cwd`), so the default `docs/` inside it always passes even though `docs/` has
 * no `.git` of its own. Otherwise `path` must itself be a git checkout root (a `.git` directory
 * or a worktree `.git` file) — a plain subdirectory of some other repository is rejected even
 * though it sits inside a git-tracked tree. */
export function validateDocsHome(path: string, workspaceRoot?: string): { ok: true } | { ok: false; reason: string } {
  const abs = resolve(path);
  const resolvedAbs = resolvedForCompare(abs);
  if (!resolvedAbs.ok) return { ok: false, reason: `${abs} goes through a broken symbolic link (${resolvedAbs.broken})` };

  if (workspaceRoot !== undefined) {
    const rootAbs = resolve(workspaceRoot);
    if (isValidGitMarker(join(rootAbs, ".git"))) {
      const resolvedRoot = resolvedForCompare(rootAbs);
      if (resolvedRoot.ok && isWithinOrEqual(resolvedAbs.path, resolvedRoot.path)) return { ok: true };
    }
  }
  const root = existsSync(abs) && statSync(abs).isDirectory() ? findCheckoutRoot(abs) : undefined;
  if (root === undefined) return { ok: false, reason: `${abs} is not inside a git checkout` };
  const resolvedRoot = resolvedForCompare(root);
  if (resolvedRoot.ok && resolvedRoot.path === resolvedAbs.path) return { ok: true };
  return { ok: false, reason: `${abs} is inside a git repository but is not itself a git checkout (its root is ${root})` };
}

function assertWorkspaceShape(workspaceRoot: string, env: Record<string, string>): void {
  if (!/^.+-workspace$/.test(basename(workspaceRoot))) {
    throw new Error(`${workspaceRoot} does not look like a workspace checkout (expected a "*-workspace" name)`);
  }
  // `--is-inside-work-tree` alone also succeeds for a directory nested inside some *other*
  // repository with no `.git` of its own, which would commit workspace.yml into that parent
  // repo instead. Require workspaceRoot itself to be the checkout root.
  const toplevel = git(workspaceRoot, env, "rev-parse", "--show-toplevel");
  const realToplevel = realpathSync(resolve(toplevel));
  const realWorkspaceRoot = realpathSync(workspaceRoot);
  if (realToplevel !== realWorkspaceRoot) {
    throw new Error(`${workspaceRoot} is not a git checkout root of its own (its repository root is ${toplevel})`);
  }
  const servicesDir = join(workspaceRoot, "services");
  if (!existsSync(servicesDir) || !statSync(servicesDir).isDirectory()) {
    throw new Error(`${workspaceRoot} has no services/ directory`);
  }
}

/** `docsAbs` and `workspaceAbs` must already be absolute. */
function docsHomeField(workspaceAbs: string, docsAbs: string): string {
  const rel = relative(workspaceAbs, docsAbs);
  const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  if (!inside) return docsAbs;
  return rel === "" ? "./" : `${rel}/`;
}

/** Checks whether `.maestro/workspace.link` is tracked in `abs`'s own git index (e.g. a user
 * force-added it). `git -C <abs>` walks up to an enclosing repo when `abs` is not itself a repo
 * root (an unconfigured service with no `.git`), so this first confirms `abs` *is* a repo root
 * before trusting an `ls-files` answer against it; otherwise it would query the wrong index. */
function checkLinkTracked(abs: string, env: Record<string, string>): { tracked: boolean } | { error: string } {
  let realAbs: string;
  try {
    realAbs = realpathSync(abs);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const toplevel = git(abs, env, "rev-parse", "--show-toplevel");
    if (realpathSync(resolve(toplevel)) !== realAbs) return { tracked: false };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  try {
    git(abs, env, "ls-files", "--error-unmatch", "--", ".maestro/workspace.link");
    return { tracked: true };
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 1) return { tracked: false };
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Removes a service's stale link file (if any) and reports whether it existed, plus a warning
 * when it was tracked in the service repo's git index: the link file is normally gitignored and
 * untracked, so removing it is never undone by a later checkout there; a tracked copy could be.
 * A failure to even check tracking still removes the link, but is surfaced as its own warning
 * rather than silently treated as untracked. */
function removeStaleLink(workspaceRoot: string, servicePath: string, env: Record<string, string>): { existed: boolean; warning?: string } {
  const abs = join(workspaceRoot, servicePath);
  const existed = readWorkspaceLink(abs) !== undefined;
  if (!existed) return { existed: false };
  const check = checkLinkTracked(abs, env);
  removeWorkspaceLink(abs);
  if ("error" in check) {
    return { existed: true, warning: `${servicePath}: could not check whether .maestro/workspace.link is tracked: ${check.error}` };
  }
  if (!check.tracked) return { existed: true };
  return { existed: true, warning: `${servicePath}: .maestro/workspace.link is tracked in git; run git rm --cached .maestro/workspace.link there` };
}

export function commit(workspaceRoot: string, plan: WorkspacePlan, env: Record<string, string>): CommitResult {
  plan = WorkspacePlanSchema.parse(plan);
  const workspaceAbs = resolve(workspaceRoot);
  const servicesDirAbs = join(workspaceAbs, "services");
  if (existsSync(servicesDirAbs)) {
    const realServicesDir = realpathSync(servicesDirAbs);
    const expectedServicesDir = join(realpathSync(workspaceAbs), "services");
    if (realServicesDir !== expectedServicesDir) {
      throw new Error(`Refusing a symbolic link services directory: ${servicesDirAbs}`);
    }
  }
  for (const entry of plan.services) {
    const target = resolve(workspaceAbs, entry.path);
    if (dirname(target) !== servicesDirAbs) throw new Error(`Invalid service path ${entry.path}; expected services/<name>`);
    if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error(`Refusing a symbolic link service path: ${entry.path}`);
  }
  assertWorkspaceShape(workspaceAbs, env);

  const docsAbs = resolve(workspaceAbs, plan.docsHome);
  const docsValidation = validateDocsHome(docsAbs, workspaceAbs);
  if (!docsValidation.ok) throw new Error(docsValidation.reason);

  const isGitCheckout = (relPath: string): boolean => isValidGitMarker(join(workspaceAbs, relPath, ".git"));
  const configuredOf = (relPath: string): boolean =>
    isGitCheckout(relPath) && existsSync(join(workspaceAbs, relPath, ".maestro", "config.yml"));

  const configInput: Record<string, unknown> = {
    services: plan.services.filter((s) => s.include && configuredOf(s.path)).map((s) => s.recipe ? { path: s.path, recipe: s.recipe } : s.path),
    docs_home: docsHomeField(workspaceAbs, docsAbs),
    controller_cap: plan.controllerCap ?? 5,
  };
  if (plan.stackIdleTimeout !== undefined) configInput.stack_idle_timeout = plan.stackIdleTimeout;
  const config = WorkspaceConfigSchema.parse(configInput);

  const workspaceYmlPath = join(workspaceAbs, ".maestro", "workspace.yml");
  const gitignorePath = join(workspaceAbs, ".gitignore");

  // Refuse up front rather than trying to preserve a pre-existing staged state through
  // rollback: if either file already has staged changes of the caller's own making, the
  // `git reset` below would wipe those out too. Nothing is written yet at this point.
  const staged = git(workspaceAbs, env, "diff", "--cached", "--name-only", "--", workspaceYmlPath, gitignorePath)
    .split("\n").filter((line) => line.length > 0);
  if (staged.length > 0) {
    throw new Error(`${staged.join(", ")} has staged changes; commit or unstage them first`);
  }

  mkdirSync(dirname(workspaceYmlPath), { recursive: true });
  const yamlText = stringify(config);
  const previousYaml = existsSync(workspaceYmlPath) ? readFileSync(workspaceYmlPath, "utf8") : undefined;
  const previousGitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : undefined;
  const yamlChanged = previousYaml !== yamlText;
  if (yamlChanged) writeFileSync(workspaceYmlPath, yamlText);

  const gitignoreResult = ensureGitignored(workspaceAbs, "services/");
  const dbGitignoreResult = ensureGitignored(workspaceAbs, ".maestro/maestro.db*");
  const gitignoreChanges: CommitResult["gitignoreChanges"] = [
    { repo: workspaceAbs, line: "services/", added: gitignoreResult.added },
    { repo: workspaceAbs, line: ".maestro/maestro.db*", added: dbGitignoreResult.added },
  ];

  // If the git commit below fails (e.g. a failing pre-commit hook), restore workspace.yml and
  // the workspace .gitignore to exactly what they were before this call — removing either if it
  // didn't exist before — so a failed commit never leaves an uncommitted workspace.yml that
  // links a service to config that was never actually recorded. Since the staged-changes check
  // above already guarantees our own `git add` started from a clean slate, `git reset` here only
  // ever undoes that add.
  const restoreWorkspaceFiles = (): string[] => {
    const failures: string[] = [];
    try {
      if (yamlChanged) {
        if (previousYaml === undefined) unlinkSync(workspaceYmlPath);
        else writeFileSync(workspaceYmlPath, previousYaml);
      }
    } catch (error) {
      failures.push(`restore workspace.yml: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      if (gitignoreResult.added || dbGitignoreResult.added) {
        if (previousGitignore === undefined) unlinkSync(gitignorePath);
        else writeFileSync(gitignorePath, previousGitignore);
      }
    } catch (error) {
      failures.push(`restore .gitignore: ${error instanceof Error ? error.message : String(error)}`);
    }
    return failures;
  };

  let commitSha: string;
  try {
    git(workspaceAbs, env, "add", "--", workspaceYmlPath, gitignorePath);
    const status = git(workspaceAbs, env, "status", "--porcelain", "--", workspaceYmlPath, gitignorePath);
    if (status.length > 0) git(workspaceAbs, env, "commit", "--only", "-m", "Update workspace.yml", "--", workspaceYmlPath, gitignorePath);
    commitSha = git(workspaceAbs, env, "rev-parse", "HEAD");
  } catch (error) {
    const original = error instanceof Error ? error : new Error(String(error));
    const failures: string[] = [];
    try { git(workspaceAbs, env, "reset", "--", workspaceYmlPath, gitignorePath); }
    catch (resetError) { failures.push(`git reset: ${resetError instanceof Error ? resetError.message : String(resetError)}`); }
    failures.push(...restoreWorkspaceFiles());
    if (failures.length > 0) {
      throw new Error(`${original.message} (rollback also failed: ${failures.join("; ")})`, { cause: original });
    }
    throw original;
  }

  const workspaceStore = openWorkspaceMainStore(workspaceAbs);
  workspaceStore.close();

  const linked: string[] = [];
  const unlinked: string[] = [];
  const excluded: CommitResult["excluded"] = [];
  const warnings: string[] = [];
  const planPaths = new Set(plan.services.map((s) => s.path));

  for (const entry of plan.services) {
    const abs = join(workspaceAbs, entry.path);
    const configured = entry.include && configuredOf(entry.path);
    if (configured) {
      writeWorkspaceLink(abs, workspaceAbs);
      const gi = ensureGitignored(abs, ".maestro/workspace.link");
      gitignoreChanges.push({ repo: entry.path, line: ".maestro/workspace.link", added: gi.added });
      linked.push(entry.path);
      continue;
    }
    const removal = removeStaleLink(workspaceAbs, entry.path, env);
    if (removal.existed) unlinked.push(entry.path);
    if (removal.warning) warnings.push(removal.warning);
    excluded.push({ path: entry.path, reason: entry.include && !isGitCheckout(entry.path) ? "not a git checkout" : "declined" });
  }

  const servicesDir = join(workspaceAbs, "services");
  if (existsSync(servicesDir)) {
    for (const child of readdirSync(servicesDir, { withFileTypes: true })) {
      if (!child.isDirectory()) continue;
      const path = join("services", child.name);
      if (planPaths.has(path)) continue;
      const removal = removeStaleLink(workspaceAbs, path, env);
      if (removal.existed) {
        unlinked.push(path);
        excluded.push({ path, reason: "removed" });
      }
      if (removal.warning) warnings.push(removal.warning);
    }
  }

  return { workspaceYmlPath, commitSha, linked, gitignoreChanges, excluded, unlinked, warnings };
}
