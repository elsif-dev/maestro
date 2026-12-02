import { execFileSync } from "node:child_process";
import { GIT_MAX_BUFFER } from "../worktree/worktree.ts";

export type CombinedDiffBoundary = {
  combinedDiffPaths(baseTree: string, tipTree: string, stackCwd: string): readonly string[];
  stackTipTree(stackCwd: string): string;
};

function validTree(tree: string): boolean {
  return /^[0-9a-f]{40,64}$/.test(tree);
}

export function stackTipTree(stackCwd: string): string {
  if (!stackCwd) throw new Error("stack worktree is required to read its tip tree");
  let tree: string;
  try {
    tree = execFileSync("git", ["rev-parse", "--verify", "HEAD^{tree}"], {
      cwd: stackCwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw new Error(`unable to read stack tip tree: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!validTree(tree)) throw new Error("git returned a missing or invalid stack tip tree");
  return tree;
}

export function combinedDiffPaths(baseTree: string, tipTree: string, stackCwd: string): readonly string[] {
  if (!stackCwd) throw new Error("stack worktree is required to read combined diff");
  if (!validTree(baseTree)) throw new Error("base tree is missing or invalid");
  if (!validTree(tipTree)) throw new Error("stack tip tree is missing or invalid");
  let output: string;
  try {
    output = execFileSync("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", baseTree, tipTree], {
      cwd: stackCwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(`unable to compute combined diff: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (output.length > 0 && !output.endsWith("\0")) throw new Error("git returned an invalid NUL-delimited combined diff");
  return output.split("\0").filter(Boolean);
}
