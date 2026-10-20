import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { githubTracker } from "../tracker/github.ts";
import { TrackerError, TrackerUnavailable } from "../tracker/tracker.ts";
import { MAESTRO_REPO } from "../version.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { prefilledUrl, renderReport, type BugReportInput } from "./report.ts";
import { redact } from "./redact.ts";

export type FileOptions = { env: Record<string, string>; bin?: string; projectRoot?: string; home?: string };

function normalizedCommentRef(ref: string): string {
  const prefix = `https://github.com/${MAESTRO_REPO}/issues/`;
  const number = ref.startsWith(prefix) ? ref.slice(prefix.length) : ref.replace(/^#/, "");
  if (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) throw new TrackerError("bad_ref", `invalid issue ref: ${ref}`);
  return `#${Number(number)}`;
}

function fallbackReason(error: unknown): string | undefined {
  if (error instanceof TrackerUnavailable ||
    (error instanceof TrackerError && ["forbidden", "kind_missing", "rate_limited"].includes(error.code)) ||
    (error instanceof Error && "code" in error && error.code === "ENOENT")) {
    return error.message;
  }
  return undefined;
}

export async function searchDuplicates(text: string, o: FileOptions) {
  const tracker = githubTracker({ repo: MAESTRO_REPO, env: o.env, bin: o.bin });
  const query = redact(text, { env: o.env, projectRoot: o.projectRoot ?? "", home: o.home ?? homedir() });
  try {
    return { results: (await tracker.search({ text: query, kind: "bug", state: "all", limit: 10 }))
      .map(({ ref, url, title, state }) => ({ ref, url, title, state })) };
  } catch (error) {
    const reason = fallbackReason(error);
    if (reason === undefined) throw error;
    return { unavailable: reason, results: [] };
  }
}

export async function fileReport(
  request: { input: BugReportInput; diagnostics: Diagnostics; commentOn?: string; dryRun?: boolean; confirmDigest?: string }, o: FileOptions,
) {
  const clean = (text: string) => redact(text, { env: o.env, projectRoot: o.projectRoot ?? "", home: o.home ?? homedir() });
  const title = clean(request.input.title);
  const body = renderReport(request.input, request.diagnostics, { env: o.env, projectRoot: o.projectRoot ?? "", home: o.home ?? homedir() });
  const url = prefilledUrl(title, body, request.input.severity);
  const ref = request.commentOn === undefined ? undefined : normalizedCommentRef(request.commentOn);
  const action = ref === undefined ? "new" : `comment:${ref}`;
  const target = ref === undefined ? `new issue in ${MAESTRO_REPO}` : `comment on ${MAESTRO_REPO}${ref}`;
  const digest = createHash("sha256").update(`${action}\n${title}\n${body}`).digest("hex");
  if (request.dryRun) return { dryRun: true, repo: MAESTRO_REPO, target, title, body, severity: request.input.severity, url, digest };
  if (request.confirmDigest !== digest) return { previewChanged: true, digest, target, title, body, url };
  const tracker = githubTracker({ repo: MAESTRO_REPO, env: o.env, bin: o.bin, createMissingSeverity: false });
  try {
    if (ref !== undefined) {
      await tracker.comment(ref, body);
      const ticket = await tracker.get(ref);
      return { commented: ticket.url };
    }
    const ticket = await tracker.create({ kind: "bug", title, body, severity: request.input.severity });
    return { filed: ticket.url, ref: ticket.ref };
  } catch (error) {
    const reason = fallbackReason(error);
    if (reason === undefined) throw error;
    return { fallback: { reason, markdown: `# ${title}\n\n${body}`, url } };
  }
}
