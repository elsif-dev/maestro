import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "../config/load.ts";
import { UsageError } from "../dispatch/launch.ts";
import { openStore } from "../store/sqlite.ts";
import { address, takeQueued, frameAnnotationTarget } from "../ux/annotations.ts";
import { follow } from "../ux/follow.ts";
import { frame } from "../inbox/framing.ts";
import { check, type Finding } from "../ux/check.ts";
import { wait as waitFeedback } from "../ux/feedback.ts";
import { init } from "../ux/init.ts";
import { settle } from "../ux/settle.ts";
import { readRounds, revert, snapshot, type Round } from "../ux/versions.ts";
import type { IO } from "./main.ts";

const OK = 0;
const ERROR = 1;

const WAIT_DEFAULT_SEC = 600;

const SUBCOMMANDS = ["init", "snapshot", "revert", "versions", "wait", "check", "settle", "annotations", "address", "follow"] as const;

class NotAGitRepo extends Error {}

function gitRoot(cwd: string, env: Record<string, string>): string {
  try {
    return realpathSync(execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    throw new NotAGitRepo();
  }
}

function gitHead(root: string, env: Record<string, string>): string {
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
}

function printFindings(io: IO, findings: Finding[]): void {
  for (const f of findings) io.stdout.write(`${f.path}:${f.line}: ${f.message}\n`);
}

/** `maestro ux <sub> <slug> ...`; see USAGE for the exact forms. */
export async function runUx(io: IO, pos: string[], v: Record<string, unknown>): Promise<number> {
  const [sub, slug, ...rest] = pos;
  if (sub === undefined || !(SUBCOMMANDS as readonly string[]).includes(sub) || (sub !== "address" && sub !== "annotations" && slug === undefined)) {
    throw new UsageError("usage: maestro ux init|versions|check|settle <slug> | ux snapshot <slug> --summary T | ux revert <slug> <n> | ux wait <slug> [--timeout SEC] | ux annotations [<slug>] [--json] | ux address <id> --reply T [--json] | ux follow <slug>");
  }
  const requiredSlug = slug ?? "";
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
  const dbPath = join(loadConfig(root).dir, "maestro.db");
  const print = (text: string, value: unknown) => {
    if (asJson) io.stdout.write(`${JSON.stringify(value)}\n`);
    else io.stdout.write(`${text}\n`);
  };

  switch (sub) {
    case "annotations": {
      if (rest.length) throw new UsageError("usage: maestro ux annotations [<slug>] [--json]");
      const store = openStore(dbPath);
      try {
        const annotations = takeQueued({ store, checkout: root, slug, now: Date.now() }).map((ann) => ({
          ...ann,
          text: frame({ id: ann.id, kind: "ux-annotation", from: "reviewer", body: ann.text }),
          target: frameAnnotationTarget(ann.id, ann.target),
        }));
        print(annotations.map((a) => `#${a.seq} ${a.url}: ${a.text}`).join("\n"), { annotations });
      } finally { store.close(); }
      return OK;
    }
    case "address": {
      if (slug === undefined || rest.length || typeof v.reply !== "string") throw new UsageError("usage: maestro ux address <id> --reply T [--json]");
      const store = openStore(dbPath);
      try {
        const annotation = address({ store, checkout: root, id: slug, reply: v.reply, now: Date.now() });
        print(`addressed #${annotation.seq}`, annotation);
      } finally { store.close(); }
      return OK;
    }
    case "follow": {
      if (rest.length) throw new UsageError("usage: maestro ux follow <slug>");
      const store = openStore(dbPath);
      const controller = new AbortController();
      const onSignal = () => controller.abort();
      process.once("SIGTERM", onSignal);
      process.once("SIGINT", onSignal);
      try {
        await follow({ store, checkout: root, slug: requiredSlug, write: (line) => io.stdout.write(`${line}\n`), pollMs: 1000, signal: controller.signal, sleep: (ms) => sleep(ms) });
      } finally {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
        store.close();
      }
      return OK;
    }
    case "init": {
      if (rest.length) throw new UsageError("usage: maestro ux init <slug> [--json]");
      const sourceSha = gitHead(root, io.env);
      const out = init(root, requiredSlug, { sourceSha });
      print(out.created ? `created ${out.dir}` : `exists ${out.dir}`, out);
      return OK;
    }
    case "versions": {
      if (rest.length) throw new UsageError("usage: maestro ux versions <slug> [--json]");
      const rounds: Round[] = readRounds(root, requiredSlug);
      print(rounds.map((r) => `v${r.round} ${r.kind} ${r.summary}`).join("\n"), { rounds });
      return OK;
    }
    case "snapshot": {
      if (rest.length) throw new UsageError("usage: maestro ux snapshot <slug> --summary T [--feedback-through ISO] [--json]");
      if (typeof v.summary !== "string" || v.summary === "") throw new UsageError("ux snapshot needs --summary T");
      if (v["feedback-through"] !== undefined && typeof v["feedback-through"] !== "string") throw new UsageError("ux snapshot needs --feedback-through ISO");
      const feedbackThrough = v["feedback-through"] as string | undefined;
      const round = snapshot(root, requiredSlug, { summary: v.summary, feedbackThrough, now: Date.now });
      print(`v${round.round}: ${round.summary}`, round);
      return OK;
    }
    case "revert": {
      if (rest.length !== 1 || !/^\d+$/.test(rest[0]!)) throw new UsageError("usage: maestro ux revert <slug> <n> [--json]");
      const round = revert(root, requiredSlug, Number(rest[0]), { now: Date.now });
      print(`v${round.round}: ${round.summary}`, round);
      return OK;
    }
    case "wait": {
      if (rest.length) throw new UsageError("usage: maestro ux wait <slug> [--timeout SEC] [--json]");
      const timeoutSec = v.timeout === undefined ? WAIT_DEFAULT_SEC : Number(v.timeout);
      if (v.timeout !== undefined && (typeof v.timeout !== "string" || !Number.isFinite(timeoutSec) || timeoutSec < 0)) {
        throw new UsageError(`bad --timeout ${String(v.timeout)}; use a number`);
      }
      const result = await waitFeedback(root, requiredSlug, { timeoutMs: timeoutSec * 1000 });
      print(result.timedOut ? "timed out" : `${result.entries.length} entr${result.entries.length === 1 ? "y" : "ies"}`, result);
      return OK;
    }
    case "check": {
      if (rest.length) throw new UsageError("usage: maestro ux check <slug> [--json]");
      const findings = check(root, requiredSlug, { settling: false });
      if (asJson) io.stdout.write(`${JSON.stringify({ findings })}\n`);
      else printFindings(io, findings);
      return findings.length ? ERROR : OK;
    }
    case "settle": {
      if (rest.length) throw new UsageError("usage: maestro ux settle <slug> [--json]");
      const out = settle(root, requiredSlug, { env: io.env });
      print(`settled ${out.commit}`, out);
      return OK;
    }
    default:
      throw new UsageError(`unknown ux subcommand ${sub}`);
  }
}
