import type { Store } from "../store/store.ts";
import type { Who } from "./inbox.ts";
import { pendingReminder } from "./nudge.ts";
import { openStore } from "../store/sqlite.ts";
import { existsSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

export type NudgeIo = {
  stdout: { write(s: string): unknown };
  stdin: AsyncIterable<Uint8Array | string>;
  env: Record<string, string>;
  cwd: string;
  now?: () => number;
  openStore?: (path: string) => Store;
  paths?: { main: string; toplevel: string };
};

function parseArgs(args: string[]): {
  event?: "PostToolUse" | "UserPromptSubmit" | "Stop";
  run?: string;
  controller?: boolean;
  format?: "json" | "text";
} {
  const result: {
    event?: "PostToolUse" | "UserPromptSubmit" | "Stop";
    run?: string;
    controller?: boolean;
    format?: "json" | "text";
  } = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--event" && i + 1 < args.length) {
      const val = args[++i];
      if (val === "PostToolUse" || val === "UserPromptSubmit" || val === "Stop") {
        result.event = val;
      }
    } else if (arg === "--run" && i + 1 < args.length) {
      result.run = args[++i];
    } else if (arg === "--controller") {
      result.controller = true;
    } else if (arg === "--format" && i + 1 < args.length) {
      const val = args[++i];
      if (val === "json" || val === "text") {
        result.format = val;
      }
    }
  }

  return result;
}

async function readAllStdin(stdin: AsyncIterable<Uint8Array | string>): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stdin) {
    if (typeof chunk === "string") {
      chunks.push(new TextEncoder().encode(chunk));
    } else {
      chunks.push(chunk);
    }
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * The main checkout and this checkout's toplevel in one git call. Not `findMainCheckout`:
 * config/checkout.ts pulls in zod through ConfigError, which this per-tool-call path can't afford.
 */
function gitPaths(cwd: string): { main: string; toplevel: string } | undefined {
  try {
    const [common, toplevel] = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim().split("\n");
    return common && toplevel ? { main: dirname(common), toplevel } : undefined;
  } catch {
    return undefined;
  }
}

export async function runInboxPending(args: string[], io: NudgeIo): Promise<0> {
  try {
    // 1. Read stdin and parse JSON
    const stdinText = await readAllStdin(io.stdin);
    let payload: { cwd?: string; stop_hook_active?: boolean } = {};
    try {
      payload = JSON.parse(stdinText);
    } catch {
      payload = {};
    }

    const cwd = payload.cwd ?? io.cwd;
    const stopHookActive = payload.stop_hook_active === true;

    // 2. Parse args
    const parsed = parseArgs(args);
    if (!parsed.event || (parsed.run === undefined) === (parsed.controller !== true)) return 0;

    // 3. --controller with MAESTRO_RUN_TOKEN set returns silently
    if (parsed.controller && io.env.MAESTRO_RUN_TOKEN) {
      return 0;
    }

    // 4. Find main checkout - outside git means silent
    const paths = io.paths ?? gitPaths(cwd);
    if (!paths) return 0;

    // 5. Check if .maestro/maestro.db exists - never create a DB
    const dbPath = join(paths.main, ".maestro", "maestro.db");
    if (!existsSync(dbPath)) {
      return 0;
    }

    // 6. Stop with stop_hook_active returns silently before opening store
    if (stopHookActive) {
      return 0;
    }

    // 7. Determine checkout for controller
    const checkout = parsed.controller ? realpathSync(paths.toplevel) : undefined;

    // 8. Open store and call pendingReminder
    const store = io.openStore ?? openStore;
    const s = store(dbPath);

    try {
      const who: Who = parsed.run
        ? { kind: "worker", runId: parsed.run }
        : { kind: "controller", checkout: checkout! };

      const reminder = pendingReminder(s, who, {
        now: io.now?.() ?? Date.now(),
        checkout,
        event: parsed.event,
      });

      if (reminder) {
        const format = parsed.format ?? "json";
        if (format === "json") {
          if (parsed.event === "Stop" && reminder.blockStop) {
            io.stdout.write(JSON.stringify({ decision: "block", reason: reminder.text }) + "\n");
          } else if (parsed.event === "PostToolUse" || parsed.event === "UserPromptSubmit") {
            io.stdout.write(
              JSON.stringify({
                hookSpecificOutput: {
                  hookEventName: parsed.event,
                  additionalContext: reminder.text,
                },
              }) + "\n"
            );
          }
        } else {
          // text format - only for non-Stop events
          if (parsed.event !== "Stop") {
            io.stdout.write(reminder.text + "\n");
          }
        }
      }
    } finally {
      s.close();
    }
  } catch {
    // Silent on any error
  }
  return 0;
}
