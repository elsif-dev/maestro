import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { StackBoundary, StackApplyResult } from "./boundaries.ts";
import { isEmptyStub } from "../runtimes/claude-stubs.ts";
import { GIT_MAX_BUFFER, git as worktreeGit, gitAsync } from "../worktree/worktree.ts";

type Entry = { id: number; branch: string; worktree: string; sourceSha?: string };
type Options = { repo: string; mainRef: string; currentRun: { id: string; emptySandboxStubs: string[] }; env?: Record<string, string> };
type Prepared = { path: string; baseTree: string; baseCommit: string };

/** Priming failed before any qa could be dispatched; the driver must hand the batch back. */
export class StackNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StackNotReadyError";
  }
}

export function stackCommitAt(stackPath: string, baseCommit: string, survivorIndex: number, env: Record<string, string>): string {
  if (!Number.isSafeInteger(survivorIndex) || survivorIndex < 1) throw new Error("invalid survivor index");
  const commits = worktreeGit(stackPath, env, "rev-list", "--first-parent", "--reverse", `${baseCommit}..HEAD`).split("\n").filter(Boolean);
  const commit = commits[survivorIndex - 1];
  if (!commit || !/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`no stack commit at survivor index ${survivorIndex}`);
  return commit;
}

export async function pushStackHead(repo: string, branch: string, commit: string, expectedRemoteSha: string, env: Record<string, string>): Promise<void> {
  await gitAsync(repo, env, "push", `--force-with-lease=${branch}:${expectedRemoteSha}`, "origin", `${commit}:refs/heads/${branch}`);
}

/** Queue merges and commits ignore a user's rerere replay and supply their own identity. */
const queueGitConfig = [
  "-c", "user.name=Maestro",
  "-c", "user.email=maestro@local",
  "-c", "rerere.enabled=false",
  "-c", "rerere.autoupdate=false",
] as const;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function requiredTree(cwd: string): string {
  const tree = git(cwd, "rev-parse", "--verify", "HEAD^{tree}");
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error("git returned no tree");
  return tree;
}

function conflictedPaths(cwd: string): string[] {
  const out = git(cwd, "diff", "--name-only", "--diff-filter=U", "-z");
  return [...new Set(out.split("\0").filter(Boolean))].sort();
}

const lockfileCommands: Record<string, { command: string; args: string[] }> = {
  "package-lock.json": { command: "npm", args: ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"] },
  "yarn.lock": { command: "yarn", args: ["install", "--mode=update-lockfile"] },
  "pnpm-lock.yaml": { command: "pnpm", args: ["install", "--lockfile-only", "--ignore-scripts"] },
  "Gemfile.lock": { command: "bundle", args: ["lock"] },
  "Cargo.lock": { command: "cargo", args: ["generate-lockfile"] },
  "poetry.lock": { command: "poetry", args: ["lock", "--no-update"] },
  "uv.lock": { command: "uv", args: ["lock"] },
  "go.sum": { command: "go", args: ["mod", "tidy"] },
  "mix.lock": { command: "mix", args: ["deps.get"] },
};

function resolveLockfiles(cwd: string, paths: string[], options: Options): string | undefined {
  const commands = new Map<string, { command: string; args: string[] }>();
  for (const path of paths) {
    const command = lockfileCommands[path.split("/").at(-1)!];
    if (!command) return undefined;
    commands.set(command.command, command);
  }
  if (!paths.length) return undefined;
  try {
    for (const path of paths) {
      git(cwd, "checkout", "--ours", "--", path);
      git(cwd, "add", "--", path);
    }
    for (const { command, args } of commands.values()) {
      execFileSync(command, args, {
        cwd, stdio: ["ignore", "pipe", "pipe"],
        ...(options.env === undefined ? {} : { env: options.env }),
      });
    }
    if (conflictedPaths(cwd).length) return undefined;
    const changed = git(cwd, "diff", "--name-only").split("\n").filter(Boolean);
    if (changed.some(path => !paths.includes(path))) return undefined;
    for (const path of paths) {
      const contents = readFileSync(join(cwd, path), "utf8");
      if (/^(<<<<<<<|=======|>>>>>>>)(?: |$)/m.test(contents)) return undefined;
    }
    git(cwd, "add", "--", ...paths);
    git(cwd, ...queueGitConfig, "commit", "--no-edit");
    return requiredTree(cwd);
  } catch {
    return undefined;
  }
}

function appendResolution(cwd: string, path: string): string | undefined {
  try {
    git(cwd, "checkout", "--conflict=diff3", "--", path);
    const content = readFileSync(join(cwd, path), "utf8");
    const lines = content.split("\n");
    const before: string[] = [];
    const ours: string[] = [];
    const theirs: string[] = [];
    const after: string[] = [];
    let state: "before" | "ours" | "ancestor" | "theirs" | "after" = "before";
    let count = 0;
    for (const line of lines) {
      if (line.startsWith("<<<<<<< ") && state === "before") { count++; state = "ours"; continue; }
      if (line.startsWith("||||||| ") && state === "ours") { state = "ancestor"; continue; }
      if (line === "=======" && state === "ancestor") { state = "theirs"; continue; }
      if (line.startsWith(">>>>>>> ") && state === "theirs") { state = "after"; continue; }
      if (state === "before") before.push(line);
      else if (state === "ours") ours.push(line);
      else if (state === "ancestor") return undefined;
      else if (state === "theirs") theirs.push(line);
      else after.push(line);
    }
    if (count !== 1 || state !== "after" || !ours.length || !theirs.length) return undefined;
    if (before.some(line => line.startsWith("<<<<<<< ") || line.startsWith("||||||| ") || line === "=======" || line.startsWith(">>>>>>> "))) return undefined;
    const mergeBase = git(cwd, "merge-base", "HEAD", "MERGE_HEAD");
    const anchor = (revision: string): number | undefined => {
      const diff = git(cwd, "diff", "-U0", mergeBase, revision, "--", path);
      const diffLines = diff.split("\n");
      const hunks = diffLines.filter(line => line.startsWith("@@ "));
      const hunkIndex = diffLines.findIndex(line => line.startsWith("@@ "));
      const hunkLines = diffLines.slice(hunkIndex + 1);
      if (hunks.length !== 1 || hunkLines.some(line => line.startsWith("-") || line.startsWith(" "))) return undefined;
      if (hunkLines.some(line => line.startsWith("+") && /^\s*(?:import\b|from\s+\S+\s+import\b|export\s+.*\bfrom\b|#include\b|require\b|use\s+)/.test(line.slice(1)))) return undefined;
      const match = /^@@ -(\d+)(?:,0)? \+\d+(?:,\d+)? @@/.exec(hunks[0]!);
      return match ? Number(match[1]) : undefined;
    };
    const oursAnchor = anchor("HEAD");
    const theirsAnchor = anchor("MERGE_HEAD");
    if (oursAnchor === undefined || oursAnchor !== theirsAnchor) return undefined;
    if (after.some(line => line.startsWith("<<<<<<< ") || line.startsWith("||||||| ") || line === "=======" || line.startsWith(">>>>>>> "))) return undefined;
    const resolved = [...before, ...ours, ...theirs, ...after].join("\n");
    writeFileSync(join(cwd, path), resolved);
    return resolved;
  } catch {
    return undefined;
  }
}

export function createStackGitBoundary(options: Options): StackBoundary<Entry> & { sourceHead(entry: Entry): string } {
  const repo = realpathSync(options.repo);
  const worktreesRoot = join(repo, ".maestro", "worktrees");
  const prepared = new Map<number, Prepared>();

  function batchPath(batchId: number, path: string): string {
    if (!Number.isSafeInteger(batchId) || batchId < 1) throw new Error("invalid batch id");
    const expected = join(worktreesRoot, `merge-queue-stack-${batchId}`);
    if (resolve(path) !== expected || realpathSync(dirname(path)) !== realpathSync(worktreesRoot)) {
      throw new Error(`not the stack worktree for batch ${batchId}`);
    }
    return expected;
  }

  function stack(batchId: number, path: string, baseTree?: string): Prepared {
    const expected = batchPath(batchId, path);
    const saved = prepared.get(batchId);
    if (!saved || saved.path !== expected || (baseTree !== undefined && saved.baseTree !== baseTree)) {
      throw new Error(`stack for batch ${batchId} is not prepared at this base`);
    }
    return saved;
  }

  /** Resolve a tree to main's tip commit or the first earlier first-parent commit with that tree. */
  function commitForTree(baseTree: string): string | undefined {
    if (!/^[0-9a-f]{40,64}$/.test(baseTree)) return undefined;
    const tip = git(repo, "rev-parse", "--verify", `${options.mainRef}^{commit}`);
    if (tip && git(repo, "rev-parse", "--verify", `${tip}^{tree}`) === baseTree) return tip;
    for (const commit of git(repo, "rev-list", "--first-parent", tip).split("\n").filter(Boolean)) {
      if (git(repo, "rev-parse", "--verify", `${commit}^{tree}`) === baseTree) return commit;
    }
    return undefined;
  }

  return {
    sourceHead(entry) {
      const sha = worktreeGit(entry.worktree, options.env ?? {}, "rev-parse", "--verify", "HEAD");
      if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error("git returned no source commit");
      return sha;
    },
    mainTree() {
      const tree = git(repo, "rev-parse", "--verify", `${options.mainRef}^{tree}`);
      if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error("git returned no main tree");
      return tree;
    },
    prepareStack(batchId, path, baseTree) {
      mkdirSync(worktreesRoot, { recursive: true });
      const expected = batchPath(batchId, path);
      if (prepared.has(batchId) || lstatSync(expected, { throwIfNoEntry: false })) {
        throw new Error(`stack for batch ${batchId} already exists`);
      }
      const baseCommit = git(repo, "rev-parse", "--verify", `${options.mainRef}^{commit}`);
      const capturedTree = git(repo, "rev-parse", "--verify", `${baseCommit}^{tree}`);
      if (!baseTree || capturedTree !== baseTree) throw new Error("main tree changed before stacking");
      git(repo, "worktree", "add", "--detach", expected, baseCommit);
      prepared.set(batchId, { path: expected, baseTree, baseCommit });
    },
    reprepareStack(batchId, path, baseTree) {
      const expected = batchPath(batchId, path);
      const saved = prepared.get(batchId);
      if (!saved || saved.path !== expected) {
        // A takeover meets the worktree the role already built; this boundary starts with an
        // empty prepared map. Adopt that worktree instead of removing and recreating it: the
        // base may be an earlier main prefix, and prepareStack would reject the main move.
        // A missing worktree is not silently created here — the caller must hand off instead.
        if (!lstatSync(expected, { throwIfNoEntry: false })) throw new StackNotReadyError("stack worktree is missing");
        const adopted = commitForTree(baseTree);
        if (!adopted) throw new StackNotReadyError("main tree changed before stacking");
        prepared.set(batchId, { path: expected, baseTree, baseCommit: adopted });
        return;
      }
      if (saved.baseTree === baseTree) return;
      // QA-only stacks are prepared at stored historical bases, so main may have moved on. A
      // base is valid when its tree is main's current tree OR an earlier commit on main's
      // first-parent history (the merge commit that produced that prefix). Merge safety is
      // enforced separately by mergeStack, which compares main with the batch's durable base.
      const baseCommit = commitForTree(baseTree);
      if (!baseCommit) throw new StackNotReadyError("main tree changed before stacking");
      git(path, "reset", "--hard", baseCommit);
      if (requiredTree(path) !== baseTree) throw new StackNotReadyError("stack reset to unexpected tree");
      prepared.set(batchId, { path: expected, baseTree, baseCommit });
    },
    preparedBaseCommit(batchId) {
      const saved = prepared.get(batchId);
      if (!saved) throw new Error(`stack for batch ${batchId} is not prepared at this base`);
      return saved.baseCommit;
    },
    ownerDirty(entry) {
      const raw = git(entry.worktree, "status", "--porcelain=v1", "-z", "--untracked-files=all");
      const fields = raw.split("\0");
      const stubs = new Set(options.currentRun.emptySandboxStubs);
      const paths: string[] = [];
      for (let i = 0; i < fields.length && fields[i]; i++) {
        const field = fields[i]!;
        if (field.length < 4 || field[2] !== " ") throw new Error("unreadable git status");
        const code = field.slice(0, 2);
        const path = field.slice(3);
        if (code.includes("R") || code.includes("C")) i++; // porcelain -z adds the source path
        if (code === "??" && stubs.has(path) && isEmptyStub(entry.worktree, path)) continue;
        paths.push(path);
      }
      const unique = [...new Set(paths)].sort();
      return { dirty: unique.length > 0, paths: unique };
    },
    apply(entry, stackPath): StackApplyResult {
      const saved = [...prepared.values()].find(value => value.path === resolve(stackPath));
      if (!saved || realpathSync(stackPath) !== saved.path) throw new Error("unknown stack worktree");
      const branch = entry.sourceSha ?? git(repo, "rev-parse", "--verify", `refs/heads/${entry.branch}^{commit}`);
      try {
        git(stackPath, ...queueGitConfig, "merge", "--no-ff", "--no-edit", branch);
      } catch (error) {
        const paths = conflictedPaths(stackPath);
        if (paths.length === 0) {
          try { git(stackPath, "merge", "--abort"); } catch { /* the original merge error is the one to surface */ }
          throw error;
        }
        const isLockfileSet = paths.every(path => Object.hasOwn(lockfileCommands, path.split("/").at(-1)!));
        const lockTree = isLockfileSet ? resolveLockfiles(stackPath, paths, options) : undefined;
        if (lockTree) return { class: "trivial", paths, tree: lockTree };
        if (!isLockfileSet) {
          const resolved: string[] = [];
          for (const path of paths) {
            if (appendResolution(stackPath, path) === undefined) break;
            resolved.push(path);
          }
          if (resolved.length === paths.length) {
            try {
              git(stackPath, "add", "--", ...paths);
              git(stackPath, ...queueGitConfig, "commit", "--no-edit");
              return { class: "trivial", paths, tree: requiredTree(stackPath) };
            } catch {
              // Fall through to abort an incomplete resolution.
            }
          }
        }
        try { git(stackPath, "merge", "--abort"); } catch { /* keep the original conflict result */ }
        return { class: "non_trivial", paths };
      }
      return { class: "clean", paths: [], tree: requiredTree(stackPath) };
    },
    resetStack(batchId, path, baseTree) {
      const saved = stack(batchId, path, baseTree);
      git(path, "reset", "--hard", saved.baseCommit);
      if (requiredTree(path) !== saved.baseTree) throw new Error("stack reset to unexpected tree");
    },
    checkoutTree(batchId, path, tree) {
      const saved = stack(batchId, path);
      if (tree === saved.baseTree) {
        git(path, "reset", "--hard", saved.baseCommit);
        if (requiredTree(path) !== saved.baseTree) throw new Error("stack reset to unexpected tree");
        return;
      }
      const env = options.env ?? {};
      const commits = worktreeGit(path, env, "rev-list", "--first-parent", "HEAD").split("\n").filter(Boolean);
      for (const commit of commits) {
        if (worktreeGit(path, env, "rev-parse", "--verify", `${commit}^{tree}`) === tree) {
          worktreeGit(path, env, "reset", "--hard", commit);
          return;
        }
      }
      throw new Error(`no commit in stack for batch ${batchId} has tree ${tree}`);
    },
    removeStack(batchId, path) {
      const saved = stack(batchId, path);
      if (lstatSync(path).isSymbolicLink() || realpathSync(path) !== saved.path) {
        throw new Error("stack worktree path changed");
      }
      git(repo, "worktree", "remove", saved.path);
      prepared.delete(batchId);
    },
  };
}
