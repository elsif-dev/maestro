import { readFileSync } from "node:fs";
import { basename } from "node:path";

/** The line the wrapper writes last when a prepare command fails. */
export const PREPARE_FAILED = "maestro prepare failed";

/** Where an attempt's prepare output goes: beside its jsonl log, never in it. */
export const prepareLogPath = (logPath: string): string => logPath.replace(/\.jsonl$/, "") + ".prepare.log";

/** Where an attempt's host-side test output goes. */
export const testLogPath = (logPath: string): string => logPath.replace(/\.jsonl$/, "") + ".test.log";

// $1 is the prepare log, $2 the command count, then the commands, then the worker argv.
// Each command runs on the host (the runtime's sandbox only wraps the worker's own tools)
// without the run token and with /dev/null stdin, so the worker still gets its piped stdin.
// exec keeps the worker in this pid and process group, so stop and timeout still reach it.
const SCRIPT = `log=$1; n=$2; shift 2
while [ "$n" -gt 0 ]; do
  printf '$ %s\\n' "$1" >>"$log"
  (unset MAESTRO_RUN_TOKEN; exec sh -c "$1") </dev/null >>"$log" 2>&1 || {
    s=$?; printf '${PREPARE_FAILED} (exit %s): %s\\n' "$s" "$1" >>"$log"; exit "$s"; }
  shift; n=$((n - 1))
done
exec "$@"`;

const TEST_SCRIPT = `prep_log=$1; n=$2; test_log=$3; test_command=$4; shift 4
while [ "$n" -gt 0 ]; do
  printf '$ %s\\n' "$1" >>"$prep_log"
  (unset MAESTRO_RUN_TOKEN; exec sh -c "$1") </dev/null >>"$prep_log" 2>&1 || {
    s=$?; printf '${PREPARE_FAILED} (exit %s): %s\\n' "$s" "$1" >>"$prep_log"; exit "$s"; }
  shift; n=$((n - 1))
done
printf '$ %s\\n' "$test_command" >>"$test_log"
(unset MAESTRO_RUN_TOKEN; exec sh -c "$test_command") </dev/null >>"$test_log" 2>&1
s=$?; printf 'maestro test exit %s\\n' "$s" >>"$test_log"
exec "$@"`;

/**
 * The worker argv behind a role's `prepare` commands. They run first, in the run's cwd
 * and outside the runtime's sandbox, so a docs role with read-only sources can still have
 * them compiled (Mix touches stale sources while it compiles). A failure ends the attempt
 * with that command's exit code and the worker never starts.
 */
export function withPrepare(argv: string[], prepare: string[], logPath: string, testCommand?: string): string[] {
  if (!prepare.length && testCommand === undefined) return argv;
  if (testCommand !== undefined) return ["/bin/sh", "-c", TEST_SCRIPT, "maestro-prepare", prepareLogPath(logPath), String(prepare.length), testLogPath(logPath), testCommand, ...prepare, ...argv];
  return ["/bin/sh", "-c", SCRIPT, "maestro-prepare", prepareLogPath(logPath), String(prepare.length), ...prepare, ...argv];
}

/**
 * An attempt's host test log when it ran `testCommand` to completion (its first line is the
 * command and its last the exit line), else null. A fallback attempt on the same tree reuses it.
 */
export function completedTestLog(logPath: string, testCommand: string): string | null {
  let text: string;
  try { text = readFileSync(testLogPath(logPath), "utf8"); } catch { return null; }
  if (!text.startsWith(`$ ${testCommand}\n`)) return null;
  return /(^|\n)maestro test exit \d+\n?$/.test(text) ? text : null;
}

/** The failure line from an attempt's prepare log, with where to read the rest; null when prepare did not fail. */
export function prepareFailure(logPath: string): string | null {
  let text: string;
  try { text = readFileSync(prepareLogPath(logPath), "utf8"); } catch { return null; }
  const last = text.trimEnd().split("\n").at(-1) ?? "";
  return last.startsWith(PREPARE_FAILED) ? `${last}; see ${basename(prepareLogPath(logPath))}` : null;
}
