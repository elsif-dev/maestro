import { execFile } from "node:child_process";
import { classify, GitHubAuthError, isAuthFailure, TIMEOUT_EXIT } from "./github-errors.ts";
import { TrackerError, TrackerUnavailable } from "./tracker.ts";

export async function ghApi(o: { bin?: string; env: Record<string, string>; timeoutMs?: number; maxBuffer?: number }, args: string[], input?: unknown): Promise<string> {
  const bin = o.bin ?? "gh";
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = execFile(bin, ["api", "-H", "Accept: application/vnd.github+json", ...args],
        { env: o.env, encoding: "utf8", timeout: o.timeoutMs ?? 15_000, maxBuffer: o.maxBuffer ?? 1024 * 1024, killSignal: "SIGKILL" },
        (error, output, stderr) => {
          if (error) { Object.assign(error, { stdout: output, stderr }); reject(error); }
          else resolve(output);
        });
      child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
    });
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean; signal?: string };
    if (e.code === "ENOENT") throw new TrackerError("invalid", `${bin}: command not found`);
    const exit = e.killed || e.signal || typeof e.code !== "number" ? TIMEOUT_EXIT : e.code;
    const kind = classify(exit, e.stderr ?? "");
    const message = e.killed || e.signal ? `gh api timed out` : e.stderr?.trim() || e.message || "gh api failed";
    if (kind === "unavailable") throw isAuthFailure(exit, e.stderr ?? "") ? new GitHubAuthError(message) : new TrackerUnavailable(message);
    throw Object.assign(new TrackerError(kind === "ok" ? "invalid" : kind, message), { stdout: e.stdout ?? "" });
  }
}

export async function ghJson(o: { bin?: string; env: Record<string, string>; timeoutMs?: number; maxBuffer?: number }, args: string[], input?: unknown): Promise<any> {
  const stdout = await ghApi(o, args, input);
  return stdout.trim() ? JSON.parse(stdout) : {};
}
