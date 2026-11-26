import { git, gitWithInput } from "../worktree/worktree.ts";

export type MergedDiffPort = {
  patchId(parentTree: string, resultTree: string): string;
};

export function gitPatchId(repo: string, env: Record<string, string>, parentTree: string, resultTree: string): string {
  const patch = git(repo, env, "diff-tree", "-p", parentTree, resultTree);
  const output = gitWithInput(repo, env, patch, "patch-id", "--stable");
  const id = output.split(/\s+/)[0];
  if (!id) throw new Error("git patch-id produced empty output");
  return id;
}

export function gitMergedDiff(repo: string, env: Record<string, string>): MergedDiffPort {
  return {
    patchId(parentTree: string, resultTree: string): string {
      return gitPatchId(repo, env, parentTree, resultTree);
    },
  };
}
