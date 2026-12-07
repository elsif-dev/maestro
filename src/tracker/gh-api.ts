import { execFile } from "node:child_process";
import { classify, GitHubAuthError, isAuthFailure, isGhDecodeFailure, TIMEOUT_EXIT } from "./github-errors.ts";
import { TrackerError, TrackerUnavailable } from "./tracker.ts";

type GhOptions = { bin?: string; env: Record<string, string>; timeoutMs?: number; maxBuffer?: number };

/** The call's args for an error message; a long graphql query is cut short. */
function describe(args: string[]): string {
  const text = args.join(" ");
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export async function ghApi(o: GhOptions, args: string[], input?: unknown): Promise<string> {
  const bin = o.bin ?? "gh";
  const maxBuffer = o.maxBuffer ?? 1024 * 1024;
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = execFile(bin, ["api", "-H", "Accept: application/vnd.github+json", ...args],
        { env: o.env, encoding: "utf8", timeout: o.timeoutMs ?? 15_000, maxBuffer, killSignal: "SIGKILL" },
        (error, output, stderr) => {
          if (error) { Object.assign(error, { stdout: output, stderr }); reject(error); }
          else resolve(output);
        });
      child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
    });
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean; signal?: string };
    if (e.code === "ENOENT") throw new TrackerError("invalid", `${bin}: command not found`);
    // Node kills gh on overflow too, so check this before the timeout branch: a too-large
    // output will not shrink on retry.
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw Object.assign(new TrackerError("invalid", `gh api ${describe(args)}: output exceeded ${maxBuffer} bytes`), { stdout: e.stdout ?? "" });
    }
    const exit = e.killed || e.signal || typeof e.code !== "number" ? TIMEOUT_EXIT : e.code;
    const stderr = e.stderr ?? "";
    const kind = classify(exit, stderr);
    let message = e.killed || e.signal ? `gh api timed out` : stderr.trim() || e.message || "gh api failed";
    if (exit !== TIMEOUT_EXIT && !isAuthFailure(exit, stderr) && isGhDecodeFailure(stderr)) {
      message = `gh api ${describe(args)}: ${stderr.trim()} (exit ${exit}, stdout ${Buffer.byteLength(e.stdout ?? "")} bytes)`;
    }
    if (kind === "unavailable") throw isAuthFailure(exit, stderr) ? new GitHubAuthError(message) : new TrackerUnavailable(message);
    throw Object.assign(new TrackerError(kind === "ok" ? "invalid" : kind, message), { stdout: e.stdout ?? "" });
  }
}

export async function ghJson(o: GhOptions, args: string[], input?: unknown): Promise<any> {
  const stdout = await ghApi(o, args, input);
  if (!stdout.trim()) return {};
  try {
    return JSON.parse(stdout);
  } catch (error) {
    // gh exited 0 with partial output: a truncated response, worth retrying (#416).
    throw new TrackerUnavailable(`gh api ${describe(args)}: invalid JSON (${Buffer.byteLength(stdout)} bytes, exit 0): ${(error as Error).message}`);
  }
}
