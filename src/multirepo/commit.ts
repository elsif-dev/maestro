import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { stringify } from "yaml";
import { git } from "../worktree/worktree.ts";
import { ensureGitignored } from "./gitignore.ts";
import { readWorkspaceLink, removeWorkspaceLink, writeWorkspaceLink } from "./link.ts";
import { WorkspaceConfigSchema, WorkspacePlanSchema } from "./schema.ts";
import { isValidGitMarker } from "./git-marker.ts";
import type { CommitResult, WorkspacePlan } from "./types.ts";

/** Walks up from `path` looking for a valid `.git` entry (directory or worktree file). */
function isGitCheckout(path: string): boolean {
  let dir = resolve(path);
  while (true) {
    if (isValidGitMarker(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** Resolves `path` to absolute and checks it sits inside a git checkout; never throws. */
export function validateDocsHome(path: string): { ok: true } | { ok: false; reason: string } {
  const abs = resolve(path);
  if (isGitCheckout(abs)) return { ok: true };
  return { ok: false, reason: `${abs} is not inside a git checkout` };
}

function assertWorkspaceShape(workspaceRoot: string, env: Record<string, string>): void {
  if (!/^.+-workspace$/.test(basename(workspaceRoot))) {
    throw new Error(`${workspaceRoot} does not look like a workspace checkout (expected a "*-workspace" name)`);
  }
  git(workspaceRoot, env, "rev-parse", "--is-inside-work-tree");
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
  const docsValidation = validateDocsHome(docsAbs);
  if (!docsValidation.ok) throw new Error(docsValidation.reason);

  const configuredOf = (relPath: string): boolean => existsSync(join(workspaceAbs, relPath, ".maestro", "config.yml"));

  const configInput: Record<string, unknown> = {
    services: plan.services.filter((s) => s.include && configuredOf(s.path)).map((s) => s.path),
    docs_home: docsHomeField(workspaceAbs, docsAbs),
    controller_cap: plan.controllerCap ?? 5,
  };
  if (plan.stackIdleTimeout !== undefined) configInput.stack_idle_timeout = plan.stackIdleTimeout;
  const config = WorkspaceConfigSchema.parse(configInput);

  const workspaceYmlPath = join(workspaceAbs, ".maestro", "workspace.yml");
  mkdirSync(dirname(workspaceYmlPath), { recursive: true });
  const yamlText = stringify(config);
  const existingYaml = existsSync(workspaceYmlPath) ? readFileSync(workspaceYmlPath, "utf8") : undefined;
  if (existingYaml !== yamlText) writeFileSync(workspaceYmlPath, yamlText);

  const gitignoreResult = ensureGitignored(workspaceAbs, "services/");
  const gitignoreChanges: CommitResult["gitignoreChanges"] = [
    { repo: workspaceAbs, line: "services/", added: gitignoreResult.added },
  ];

  const gitignorePath = join(workspaceAbs, ".gitignore");
  git(workspaceAbs, env, "add", "--", workspaceYmlPath, gitignorePath);
  const status = git(workspaceAbs, env, "status", "--porcelain", "--", workspaceYmlPath, gitignorePath);
  if (status.length > 0) git(workspaceAbs, env, "commit", "--only", "-m", "Update workspace.yml", "--", workspaceYmlPath, gitignorePath);
  const commitSha = git(workspaceAbs, env, "rev-parse", "HEAD");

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
    excluded.push({ path: entry.path, reason: "declined" });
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
