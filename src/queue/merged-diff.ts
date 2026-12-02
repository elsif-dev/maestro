import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeError } from "../worktree/worktree.ts";

export type MergedDiffPort = {
  patchId(parentTree: string, resultTree: string): string;
};

function gitFailure(name: string, result: SpawnSyncReturns<Buffer | string>): WorktreeError {
  const stderr = String(result.stderr ?? "").trim();
  const error = new WorktreeError(
    stderr || result.error?.message ||
    (result.signal ? `git ${name} terminated by ${result.signal}` : `git ${name} exited with status ${result.status ?? "unknown"}`),
  );
  if (result.status !== null) error.status = result.status;
  return error;
}

export function gitPatchId(repo: string, env: Record<string, string>, parentTree: string, resultTree: string): string {
  // Stream the patch through a temp file: a whole merged range can be far larger than
  // execFileSync's buffer, and patch-id only needs the bytes on stdin.
  const dir = mkdtempSync(join(tmpdir(), "maestro-patch-id-"));
  const patchPath = join(dir, "patch");
  try {
    const output = openSync(patchPath, "w");
    try {
      const diff = spawnSync("git", ["-C", repo, "diff-tree", "-p", parentTree, resultTree], {
        env, stdio: ["ignore", output, "pipe"],
      });
      if (diff.status !== 0) throw gitFailure("diff-tree", diff);
    } finally {
      closeSync(output);
    }

    const input = openSync(patchPath, "r");
    let patch: string;
    try {
      const patched = spawnSync("git", ["-C", repo, "patch-id", "--stable"], {
        env, stdio: [input, "pipe", "pipe"], encoding: "utf8",
      });
      if (patched.status !== 0) throw gitFailure("patch-id", patched);
      patch = patched.stdout;
    } finally {
      closeSync(input);
    }

    const id = patch.split(/\s+/)[0];
    if (!id) throw new Error("git patch-id produced empty output");
    return id;
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

export function gitMergedDiff(repo: string, env: Record<string, string>): MergedDiffPort {
  return {
    patchId(parentTree: string, resultTree: string): string {
      return gitPatchId(repo, env, parentTree, resultTree);
    },
  };
}
