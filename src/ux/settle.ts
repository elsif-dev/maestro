import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { check } from "./check.ts";
import { assertSafeUxDir, UxError, uxPaths } from "./paths.ts";
import { hashRenderables } from "./renderables.ts";

function git(root: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8" }).trim();
}

export function settle(root: string, slug: string, o: { env: Record<string, string> }): { commit: string } {
  assertSafeUxDir(root, slug);
  const paths = uxPaths(root, slug);
  let settledStat;
  try { settledStat = lstatSync(paths.settled); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && String(error.code) === "ENOENT")) throw error;
  }
  if (settledStat?.isSymbolicLink()) {
    throw new UxError(`refusing to use symlinked settlement record ${paths.settled}`);
  }
  const findings = check(root, slug, { settling: true });
  if (findings.length > 0) throw new UxError(findings.map((f) => `${f.path}:${f.line}: ${f.message}`).join("\n"));
  const snapshot = hashRenderables(paths.mockups);
  if (snapshot.files.length === 0) throw new UxError(`no renderable mockups found in ${paths.mockups}`);

  const priorUx = readFileSync(paths.ux);
  const hadManifest = existsSync(paths.settled);
  const priorManifest = hadManifest ? readFileSync(paths.settled) : undefined;
  const text = priorUx.toString("utf8").replace(/^\*\*Status:\*\*.*$/m, "**Status:** Approved");
  const manifest = `${JSON.stringify(snapshot)}\n`;

  const uxRel = relative(root, paths.ux);
  const mockupsRel = relative(root, paths.mockups);
  const settledRel = relative(root, paths.settled);
  const indexPath = resolve(root, git(root, o.env, "rev-parse", "--git-path", "index"));
  const priorIndex = existsSync(indexPath) ? readFileSync(indexPath) : undefined;
  let committed = false;
  let commit: string;
  try {
    writeFileSync(paths.ux, text);
    writeFileSync(paths.settled, manifest);
    git(root, o.env, "add", "--", uxRel, mockupsRel, settledRel);
    const changed = git(root, o.env, "diff", "--name-only", "HEAD", "--", uxRel, mockupsRel, settledRel);
    if (changed) {
      git(root, o.env, "commit", "--only", "-m", `ux: approve ${slug}`, "--", uxRel, mockupsRel, settledRel);
      committed = true;
    } else committed = true;
    commit = git(root, o.env, "rev-parse", "HEAD");
  } catch (error) {
    if (committed) throw error;
    try {
      writeFileSync(paths.ux, priorUx);
      if (hadManifest) writeFileSync(paths.settled, priorManifest!);
      else rmSync(paths.settled, { force: true });
      if (priorIndex) writeFileSync(indexPath, priorIndex);
      else rmSync(indexPath, { force: true });
    } catch (rollbackError) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`, { cause: error });
    }
    throw error;
  }

  const after = hashRenderables(paths.mockups);
  if (JSON.stringify(after) !== JSON.stringify(snapshot)) {
    throw new UxError(`commit ${commit} was created, but mockups changed during settlement; ux check will report the review changed and it must be re-reviewed`);
  }
  return { commit };
}
