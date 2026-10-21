import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { checkPath } from "./check.ts";
import { docType, parseDoc, setStatus, type DocType } from "./doc.ts";
import { approvalMessage } from "./stages.ts";
import { FeatureError, type FeatureRef } from "./ref.ts";

export type Approval = { root: string; path: string; type: DocType; key: string; commit: string; ref: FeatureRef; env: Record<string, string> };
export type Mirror = (a: Approval) => Promise<void>;

type ApprovalResult = { commit: string; type: DocType; key: string; mirror: "done" | "skipped" | { error: string }; warning?: string };

function git(root: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export async function approve(o: { root: string; path: string; ref: FeatureRef; roles: string[]; env: Record<string, string>; mirror?: Mirror }): Promise<ApprovalResult> {
  const type = docType(o.path);
  if (!type) throw new FeatureError("findings", `1 findings; run maestro feature check ${o.path}`);
  const findings = checkPath(o.root, o.path, o.roles);
  if (findings.length) throw new FeatureError("findings", `${findings.length} findings; run maestro feature check ${o.path}`);

  const text = readFileSync(`${o.root}/${o.path}`, "utf8");
  const parsed = parseDoc(o.path, text);
  const message = approvalMessage(type, o.ref.key);
  if (parsed.status === "Approved" && git(o.root, o.env, "status", "--porcelain", "--", o.path) === "") {
    const latest = git(o.root, o.env, "log", "-1", "--format=%H%x00%s", "--", o.path).split("\0");
    if (latest[1] === message) return mirrorResult(o, type, latest[0]!);
  }

  writeFileSync(`${o.root}/${o.path}`, setStatus(text, "Approved"));
  git(o.root, o.env, "add", "--", o.path);
  git(o.root, o.env, "commit", "--only", "-m", message, "--", o.path);
  const commit = git(o.root, o.env, "rev-parse", "HEAD");
  return mirrorResult(o, type, commit);
}

async function mirrorResult(o: { root: string; path: string; ref: FeatureRef; env: Record<string, string>; mirror?: Mirror }, type: DocType, commit: string): Promise<ApprovalResult> {
  if (!o.mirror) return { commit, type, key: o.ref.key, mirror: "skipped" };
  try {
    await o.mirror({ root: o.root, path: o.path, type, key: o.ref.key, commit, ref: o.ref, env: o.env });
    return { commit, type, key: o.ref.key, mirror: "done" };
  } catch (error) {
    const warning = error instanceof Error ? error.message : String(error);
    return { commit, type, key: o.ref.key, mirror: { error: warning }, warning };
  }
}
