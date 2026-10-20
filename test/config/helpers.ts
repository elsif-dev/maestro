import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const repoDirs = new Set<string>();
process.on("exit", () => {
  for (const dir of repoDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Best effort at process exit. */ }
  }
});

export const BASE = `version: 1
reference_tier: sonnet
tiers:
  - name: free
    runtime: opencode
    models: [local/x]
    context: 65536
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
  - name: sonnet
    runtime: claude
    models: [claude-sonnet-5]
    context: 200000
    price: {input: 2, output: 10, cache_read: 0.2, cache_write: 2.5}
  - name: opus
    runtime: claude
    models: [claude-opus-5-5]
    context: 200000
    price: {input: 4, output: 20, cache_read: 0.2, cache_write: 5}
roles:
  explorer:
    description: Finds code.
    access: read
    floor: free
    default_tier: sonnet
    prompt: You explore.
`;

/** A temp git repo with .maestro files; returns its path. */
export function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "maestro-cfg-"));
  repoDirs.add(root);
  execFileSync("git", ["init", "-q", root]);
  for (const [rel, body] of Object.entries(files)) {
    const p = join(root, ".maestro", rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
  return root;
}

export function repoWith(config: string, local?: string, extra: Record<string, string> = {}): string {
  return makeRepo({ "config.yml": config, ...(local === undefined ? {} : { "config.local.yml": local }), ...extra });
}
