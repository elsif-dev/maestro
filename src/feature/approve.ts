import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { checkPath } from "./check.ts";
import { approvalCommit, changedSinceApproval } from "./history.ts";
import { docType, parseDoc, setStatus, type DocType } from "./doc.ts";
import { approvalMessage } from "./stages.ts";
import { FeatureError, type FeatureRef } from "./ref.ts";
import { hashRenderables, type RenderableHashes } from "../ux/renderables.ts";
import { recordUxApproval, startUx, type UxGateEvents } from "./ux-gate.ts";

export type Approval = { root: string; path: string; type: DocType; key: string; commit: string; ref: FeatureRef; env: Record<string, string> };
export type Mirror = (a: Approval) => Promise<void>;

type ApprovalResult = { commit: string; type: DocType; key: string; mirror: "done" | "skipped" | { error: string }; warning?: string; ux_approval?: { digest: string; files: number } };
type ApproveInput = { root: string; path: string; ref: FeatureRef; roles: string[]; env: Record<string, string>; mirror?: Mirror; events?: UxGateEvents; now?: () => number };

function git(root: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export async function approve(o: ApproveInput): Promise<ApprovalResult> {
  const type = docType(o.path);
  if (!type) throw new FeatureError("findings", `1 findings; run maestro feature check ${o.path}`);
  const findings = checkPath(o.root, o.path, o.roles);
  if (findings.length) throw new FeatureError("findings", `${findings.length} findings; run maestro feature check ${o.path}`);

  const ux = type === 'ux' && o.ref.kind === 'feature' && o.events
    ? hashRenderables(join(o.root, o.ref.folder!, 'mockups')) : undefined;
  if (ux && o.events) {
    const start = startUx({ events: o.events, featureKey: o.ref.key, docPath: o.path, now: o.now ?? Date.now });
    if ('result' in start) throw new Error(start.stderr);
  }

  const text = readFileSync(`${o.root}/${o.path}`, "utf8");
  const parsed = parseDoc(o.path, text);
  const message = approvalMessage(type, o.ref.key);
  if (parsed.status === "Approved" && git(o.root, o.env, "status", "--porcelain", "--", o.path) === "") {
    const existing = approvalCommit(o.root, o.path, type, o.ref.key, o.env);
    if (existing && !changedSinceApproval(o.root, o.path, type, o.ref.key, o.env)) {
      const prior = ux && o.events?.forGate(o.ref.key, 'ux', posix.normalize(o.path))
        .find((row) => row.unique_key === `ux_approval:${existing}`);
      const priorDigest = prior?.data && typeof prior.data === 'object' && 'digest' in prior.data ? prior.data.digest : undefined;
      if (!ux || !prior || priorDigest === ux.digest) return finishApproval(o, type, existing, ux);
    }
    // The approved content is already committed, so record approval with an empty marker commit.
    if (ux) verifyDigest(o, ux.digest);
    git(o.root, o.env, "commit", "--only", "--allow-empty", "-m", message);
    return finishApproval(o, type, git(o.root, o.env, "rev-parse", "HEAD"), ux);
  }

  if (ux) verifyDigest(o, ux.digest);
  writeFileSync(`${o.root}/${o.path}`, setStatus(text, "Approved"));
  git(o.root, o.env, "add", "--", o.path);
  git(o.root, o.env, "commit", "--only", "-m", message, "--", o.path);
  const commit = git(o.root, o.env, "rev-parse", "HEAD");
  return finishApproval(o, type, commit, ux);
}

function verifyDigest(o: ApproveInput, expected: string): RenderableHashes {
  const current = hashRenderables(join(o.root, o.ref.folder!, 'mockups'));
  if (current.digest !== expected) throw new Error('mockup drift during UX approval: renderable digest changed before approval evidence was recorded');
  return current;
}

async function finishApproval(o: ApproveInput, type: DocType, commit: string, ux?: RenderableHashes): Promise<ApprovalResult> {
  if (!ux || !o.events) return mirrorResult(o, type, commit);
  verifyDigest(o, ux.digest);
  const recorded = recordUxApproval({ events: o.events, featureKey: o.ref.key, docPath: o.path, commit, digest: ux.digest,
    files: ux.files, at: (o.now ?? Date.now)(), currentDigest: ux.digest });
  if (recorded.revision_hash !== commit || !recorded.data || typeof recorded.data !== 'object'
    || !('digest' in recorded.data) || recorded.data.digest !== ux.digest) {
    throw new Error('mockup drift during UX approval: approval evidence does not match this commit and digest');
  }
  const result = await mirrorResult(o, type, commit);
  return { ...result, ux_approval: { digest: ux.digest, files: ux.files.length } };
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
