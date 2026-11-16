import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { check, type Finding } from "./check.ts";
import { assertSafeUxDir, uxPaths } from "./paths.ts";
import { diffRenderables, hashRenderables, type RenderableFile } from "./renderables.ts";

export type SettlementState = "draft" | "settled" | "changed" | "unhashed" | "invalid";
export type UxCheckResult = { findings: Finding[]; settled: SettlementState };

type Manifest = { digest: string; files: RenderableFile[] };
const SHA256_RE = /^[a-f0-9]{64}$/;
const EXTENSIONS = new Set([".html", ".htm", ".txt", ".ansi"]);

function validManifest(value: unknown): value is Manifest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "digest,files" || typeof record.digest !== "string" || !SHA256_RE.test(record.digest) || !Array.isArray(record.files)) return false;
  let prior: string | undefined;
  for (const item of record.files) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
    const file = item as Record<string, unknown>;
    if (Object.keys(file).sort().join(",") !== "path,sha256" || typeof file.path !== "string" || typeof file.sha256 !== "string" || !SHA256_RE.test(file.sha256)) return false;
    const parts = file.path.split("/");
    const ext = file.path.slice(file.path.lastIndexOf("."));
    if (!file.path || file.path.startsWith("/") || file.path.includes("\\") || parts.some((part) => !part || part === "." || part === "..") || !EXTENSIONS.has(ext)) return false;
    if (prior !== undefined && file.path <= prior) return false;
    prior = file.path;
  }
  return true;
}

function invalid(path: string, message: string, findings: Finding[]): UxCheckResult {
  findings.push({ path, line: 1, message });
  return { findings, settled: "invalid" };
}

/** Check structural UX validity and whether an Approved review still matches its settled renderable snapshot. */
export function checkReview(root: string, slug: string): UxCheckResult {
  let paths;
  try {
    assertSafeUxDir(root, slug);
    paths = uxPaths(root, slug);
  } catch (error) {
    const path = `.maestro/docs/ux/${slug}/settled.json`;
    return invalid(path, error instanceof Error ? error.message : "unsafe UX review path", []);
  }
  const manifestPath = join(paths.dir, "settled.json");
  const relativeManifest = relative(root, manifestPath);
  let findings: Finding[];
  try {
    findings = check(root, slug, { settling: false });
  } catch (error) {
    findings = [{ path: relative(root, paths.ux), line: 1, message: error instanceof Error ? error.message : "unable to check UX review" }];
  }

  let status: string | undefined;
  try {
    if (existsSync(paths.ux) && !lstatSync(paths.ux).isSymbolicLink()) {
      status = readFileSync(paths.ux, "utf8").split(/\r?\n/).find((line) => line.startsWith("**Status:**"))?.slice("**Status:**".length).trim();
    }
  } catch {
    // Structural check already reports unreadable or unsafe UX documents.
  }
  if (status === "Draft") return { findings, settled: "draft" };
  if (status !== "Approved") {
    if (!findings.some((finding) => /status/i.test(finding.message))) findings.push({ path: relative(root, paths.ux), line: 1, message: "unrecognized or missing **Status:** value" });
    return { findings, settled: "invalid" };
  }

  let current;
  try {
    current = hashRenderables(paths.mockups);
  } catch (error) {
    const message = error instanceof Error ? error.message : "unable to read mockups";
    return invalid(relative(root, paths.mockups), `invalid renderable tree: ${message}`, findings);
  }
  let manifest: Manifest;
  try {
    if (!existsSync(manifestPath)) {
      if (current.files.length === 0) return invalid(relative(root, paths.mockups), "invalid renderable tree: no renderable mockups", findings);
      findings.push({ path: relativeManifest, line: 1, message: "approved review is unhashed: settled.json missing" });
      return { findings, settled: "unhashed" };
    }
    if (lstatSync(manifestPath).isSymbolicLink()) return invalid(relativeManifest, "invalid settlement record: settled.json is a symlink", findings);
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!validManifest(parsed)) return invalid(relativeManifest, "invalid settlement record: settled.json", findings);
    if (parsed.files.length === 0) return invalid(relativeManifest, "invalid settlement record: settled.json", findings);
    manifest = parsed;
  } catch (error) {
    return invalid(relativeManifest, error instanceof Error && "code" in error ? `invalid settlement record: settled.json (${String(error.code)})` : "invalid settlement record: settled.json", findings);
  }
  if (current.files.length === 0 && manifest.files.length === 0) return invalid(relative(root, paths.mockups), "invalid renderable tree: no renderable mockups", findings);

  const diff = diffRenderables(manifest.files, current.files);
  const drift = [
    ...diff.added.map((path) => ({ path, operation: "added" })),
    ...diff.changed.map((path) => ({ path, operation: "changed" })),
    ...diff.removed.map((path) => ({ path, operation: "removed" })),
  ].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (drift.length) {
    findings = [
      ...drift.map(({ path, operation }) => ({ path: relativeManifest, line: 1, message: `review changed: ${operation} ${path}` })),
      ...findings,
    ];
    return { findings, settled: "changed" };
  }
  if (manifest.digest !== current.digest) return invalid(relativeManifest, "invalid settlement record: settled.json digest mismatch", findings);
  return { findings, settled: "settled" };
}
