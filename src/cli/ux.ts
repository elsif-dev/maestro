import { execFileSync } from "node:child_process";
import { UsageError } from "../dispatch/launch.ts";
import { check, type Finding } from "../ux/check.ts";
import { newestAt, pending, wait as waitFeedback } from "../ux/feedback.ts";
import { init } from "../ux/init.ts";
import { settle } from "../ux/settle.ts";
import { readRounds, revert, snapshot, type Round } from "../ux/versions.ts";
import type { IO } from "./main.ts";

const OK = 0;
const ERROR = 1;

const WAIT_DEFAULT_SEC = 600;

const SUBCOMMANDS = ["init", "snapshot", "revert", "versions", "wait", "check", "settle"] as const;

class NotAGitRepo extends Error {}

function gitRoot(cwd: string, env: Record<string, string>): string {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new NotAGitRepo();
  }
}

function gitHead(root: string, env: Record<string, string>): string {
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
}

/** The greatest `at` among feedback pending right now, or null when nothing is pending. */
function feedbackThroughFor(root: string, slug: string): string | null {
  return newestAt(pending(root, slug).entries);
}

function printFindings(io: IO, findings: Finding[]): void {
  for (const f of findings) io.stdout.write(`${f.path}:${f.line}: ${f.message}\n`);
}

/** `maestro ux <sub> <slug> ...`; see USAGE for the exact forms. */
export async function runUx(io: IO, pos: string[], v: Record<string, unknown>): Promise<number> {
  const [sub, slug, ...rest] = pos;
  if (sub === undefined || !(SUBCOMMANDS as readonly string[]).includes(sub) || slug === undefined) {
    throw new UsageError("usage: maestro ux init|versions|check|settle <slug> | ux snapshot <slug> --summary T | ux revert <slug> <n> | ux wait <slug> [--timeout SEC]");
  }
  let root: string;
  try {
    root = gitRoot(io.cwd, io.env);
  } catch (e) {
    if (e instanceof NotAGitRepo) {
      io.stderr.write("maestro ux: not in a git repository\n");
      return ERROR;
    }
    throw e;
  }
  const asJson = v.json === true;
  const print = (text: string, value: unknown) => {
    if (asJson) io.stdout.write(`${JSON.stringify(value)}\n`);
    else io.stdout.write(`${text}\n`);
  };

  switch (sub) {
    case "init": {
      if (rest.length) throw new UsageError("usage: maestro ux init <slug> [--json]");
      const sourceSha = gitHead(root, io.env);
      const out = init(root, slug, { sourceSha });
      print(out.created ? `created ${out.dir}` : `exists ${out.dir}`, out);
      return OK;
    }
    case "versions": {
      if (rest.length) throw new UsageError("usage: maestro ux versions <slug> [--json]");
      const rounds: Round[] = readRounds(root, slug);
      print(rounds.map((r) => `v${r.round} ${r.kind} ${r.summary}`).join("\n"), { rounds });
      return OK;
    }
    case "snapshot": {
      if (rest.length) throw new UsageError("usage: maestro ux snapshot <slug> --summary T [--json]");
      if (typeof v.summary !== "string" || v.summary === "") throw new UsageError("ux snapshot needs --summary T");
      const feedbackThrough = feedbackThroughFor(root, slug);
      const round = snapshot(root, slug, { summary: v.summary, feedbackThrough, now: Date.now });
      print(`v${round.round}: ${round.summary}`, round);
      return OK;
    }
    case "revert": {
      if (rest.length !== 1 || !/^\d+$/.test(rest[0]!)) throw new UsageError("usage: maestro ux revert <slug> <n> [--json]");
      const round = revert(root, slug, Number(rest[0]), { now: Date.now });
      print(`v${round.round}: ${round.summary}`, round);
      return OK;
    }
    case "wait": {
      if (rest.length) throw new UsageError("usage: maestro ux wait <slug> [--timeout SEC] [--json]");
      const timeoutSec = v.timeout === undefined ? WAIT_DEFAULT_SEC : Number(v.timeout);
      if (v.timeout !== undefined && (typeof v.timeout !== "string" || !Number.isFinite(timeoutSec) || timeoutSec < 0)) {
        throw new UsageError(`bad --timeout ${String(v.timeout)}; use a number`);
      }
      const result = await waitFeedback(root, slug, { timeoutMs: timeoutSec * 1000 });
      print(result.timedOut ? "timed out" : `${result.entries.length} entr${result.entries.length === 1 ? "y" : "ies"}`, result);
      return OK;
    }
    case "check": {
      if (rest.length) throw new UsageError("usage: maestro ux check <slug> [--json]");
      const findings = check(root, slug, { settling: false });
      if (asJson) io.stdout.write(`${JSON.stringify({ findings })}\n`);
      else printFindings(io, findings);
      return findings.length ? ERROR : OK;
    }
    case "settle": {
      if (rest.length) throw new UsageError("usage: maestro ux settle <slug> [--json]");
      const out = settle(root, slug, { env: io.env });
      print(`settled ${out.commit}`, out);
      return OK;
    }
    default:
      throw new UsageError(`unknown ux subcommand ${sub}`);
  }
}
