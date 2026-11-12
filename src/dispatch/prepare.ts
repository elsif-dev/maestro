import { readFileSync } from "node:fs";
import { basename } from "node:path";

/** The line the wrapper writes last when a prepare command fails. */
export const PREPARE_FAILED = "maestro prepare failed";

/** Where an attempt's prepare output goes: beside its jsonl log, never in it. */
export const prepareLogPath = (logPath: string): string => logPath.replace(/\.jsonl$/, "") + ".prepare.log";

/** Where an attempt's host-side test output goes. */
export const testLogPath = (logPath: string): string => logPath.replace(/\.jsonl$/, "") + ".test.log";

/** Where a command's complete sampling artifact goes, beside its attempt log. */
export const sampleArtifactPath = (logPath: string, index: number): string => logPath.replace(/\.jsonl$/, "") + `.sample.${index}.json`;
/** Attempt-wide load trail shared by every sampled command. */
export const loadTrailPath = (logPath: string): string => logPath.replace(/\.jsonl$/, "") + ".load.json";

// $1 is the prepare log, $2 the command count, then the commands, then the worker argv.
// Each command runs on the host (the runtime's sandbox only wraps the worker's own tools)
// without the run token and with /dev/null stdin, so the worker still gets its piped stdin.
// exec keeps the worker in this pid and process group, so stop and timeout still reach it.
const SCRIPT = `log=$1; n=$2; shift 2
sample_node=\${MAESTRO_SAMPLE_NODE:-}; sample_main=\${MAESTRO_SAMPLE_MAIN:-}; sample_run=\${MAESTRO_SAMPLE_RUN:-}; sample_attempt=\${MAESTRO_SAMPLE_ATTEMPT:-}; sample_checkout=\${MAESTRO_SAMPLE_CHECKOUT:-}
load_threshold=\${MAESTRO_SAMPLE_LOAD_THRESHOLD:-}; load_trail=\${MAESTRO_SAMPLE_LOAD_TRAIL:-}
leased=0
if [ -n "\${MAESTRO_LEASE_ID:-}" ]; then
  lease_cli() { if [ -n "\${MAESTRO_LEASE_MAIN:-}" ]; then "$MAESTRO_LEASE_NODE" "$MAESTRO_LEASE_MAIN" _lease "$@"; else "$MAESTRO_LEASE_NODE" _lease "$@"; fi; }
  lease_cli adopt --pid "$$" || {
    s=$?; printf '${PREPARE_FAILED} (exit %s): lease adopt\\n' "$s" >>"$log"; exit 127; }
  leased=1
  trap 'lease_cli release >/dev/null 2>&1 || true' EXIT
fi
while [ "$n" -gt 0 ]; do
  kind=$1; index=$2; artifact=$3; command=$4; shift 4
  printf '$ %s\\n' "$command" >>"$log"
  if [ -n "$sample_node" ]; then
    if [ -n "$load_threshold" ]; then
      if [ -n "$sample_main" ]; then "$sample_node" "$sample_main" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" --load-threshold "$load_threshold" --load-trail "$load_trail" -- "$command" </dev/null >>"$log" 2>&1
      else "$sample_node" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" --load-threshold "$load_threshold" --load-trail "$load_trail" -- "$command" </dev/null >>"$log" 2>&1; fi
    elif [ -n "$sample_main" ]; then "$sample_node" "$sample_main" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" -- "$command" </dev/null >>"$log" 2>&1
    else "$sample_node" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" -- "$command" </dev/null >>"$log" 2>&1; fi
  else (unset MAESTRO_RUN_TOKEN MAESTRO_LEASE_ID MAESTRO_LEASE_PROOF MAESTRO_LEASE_NODE MAESTRO_LEASE_MAIN MAESTRO_SAMPLE_NODE MAESTRO_SAMPLE_MAIN MAESTRO_SAMPLE_RUN MAESTRO_SAMPLE_ATTEMPT MAESTRO_SAMPLE_CHECKOUT; exec sh -c "$command") </dev/null >>"$log" 2>&1; fi || {
    s=$?; printf '${PREPARE_FAILED} (exit %s): %s\\n' "$s" "$command" >>"$log"; exit "$s"; }
  n=$((n - 1))
done
if [ "$leased" -eq 1 ]; then
  trap - EXIT
  if ! lease_cli release; then exit 127; fi
  unset MAESTRO_LEASE_ID MAESTRO_LEASE_PROOF MAESTRO_LEASE_NODE MAESTRO_LEASE_MAIN
fi
unset MAESTRO_SAMPLE_NODE MAESTRO_SAMPLE_MAIN MAESTRO_SAMPLE_RUN MAESTRO_SAMPLE_ATTEMPT MAESTRO_SAMPLE_CHECKOUT
exec "$@"`;

const TEST_SCRIPT = `prep_log=$1; n=$2; prepare_count=$2; test_log=$3; test_command=$4; test_artifact=$5; shift 5
sample_node=\${MAESTRO_SAMPLE_NODE:-}; sample_main=\${MAESTRO_SAMPLE_MAIN:-}; sample_run=\${MAESTRO_SAMPLE_RUN:-}; sample_attempt=\${MAESTRO_SAMPLE_ATTEMPT:-}; sample_checkout=\${MAESTRO_SAMPLE_CHECKOUT:-}
load_threshold=\${MAESTRO_SAMPLE_LOAD_THRESHOLD:-}; load_trail=\${MAESTRO_SAMPLE_LOAD_TRAIL:-}
leased=0
if [ -n "\${MAESTRO_LEASE_ID:-}" ]; then
  lease_cli() { if [ -n "\${MAESTRO_LEASE_MAIN:-}" ]; then "$MAESTRO_LEASE_NODE" "$MAESTRO_LEASE_MAIN" _lease "$@"; else "$MAESTRO_LEASE_NODE" _lease "$@"; fi; }
  lease_cli adopt --pid "$$" || {
    s=$?; printf '${PREPARE_FAILED} (exit %s): lease adopt\\n' "$s" >>"$prep_log"; exit 127; }
  leased=1
  trap 'lease_cli release >/dev/null 2>&1 || true' EXIT
fi
while [ "$n" -gt 0 ]; do
  kind=$1; index=$2; artifact=$3; command=$4; shift 4
  printf '$ %s\\n' "$command" >>"$prep_log"
  if [ -n "$sample_node" ]; then
    if [ -n "$load_threshold" ]; then
      if [ -n "$sample_main" ]; then "$sample_node" "$sample_main" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" --load-threshold "$load_threshold" --load-trail "$load_trail" -- "$command" </dev/null >>"$prep_log" 2>&1
      else "$sample_node" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" --load-threshold "$load_threshold" --load-trail "$load_trail" -- "$command" </dev/null >>"$prep_log" 2>&1; fi
    elif [ -n "$sample_main" ]; then "$sample_node" "$sample_main" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" -- "$command" </dev/null >>"$prep_log" 2>&1
    else "$sample_node" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" -- "$command" </dev/null >>"$prep_log" 2>&1; fi
  else (unset MAESTRO_RUN_TOKEN MAESTRO_LEASE_ID MAESTRO_LEASE_PROOF MAESTRO_LEASE_NODE MAESTRO_LEASE_MAIN MAESTRO_SAMPLE_NODE MAESTRO_SAMPLE_MAIN MAESTRO_SAMPLE_RUN MAESTRO_SAMPLE_ATTEMPT MAESTRO_SAMPLE_CHECKOUT; exec sh -c "$command") </dev/null >>"$prep_log" 2>&1; fi || {
    s=$?; printf '${PREPARE_FAILED} (exit %s): %s\\n' "$s" "$command" >>"$prep_log"; exit "$s"; }
  n=$((n - 1))
done
printf '$ %s\\n' "$test_command" >>"$test_log"
  if [ -n "$sample_node" ]; then
    index=$prepare_count; kind=test; artifact=$test_artifact
    if [ -n "$load_threshold" ]; then
      if [ -n "$sample_main" ]; then "$sample_node" "$sample_main" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" --load-threshold "$load_threshold" --load-trail "$load_trail" -- "$test_command" </dev/null >>"$test_log" 2>&1
      else "$sample_node" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" --load-threshold "$load_threshold" --load-trail "$load_trail" -- "$test_command" </dev/null >>"$test_log" 2>&1; fi
    elif [ -n "$sample_main" ]; then "$sample_node" "$sample_main" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" -- "$test_command" </dev/null >>"$test_log" 2>&1
    else "$sample_node" _sample --kind "$kind" --index "$index" --artifact "$artifact" --run "$sample_run" --attempt "$sample_attempt" --checkout "$sample_checkout" -- "$test_command" </dev/null >>"$test_log" 2>&1; fi
  else (unset MAESTRO_RUN_TOKEN MAESTRO_LEASE_ID MAESTRO_LEASE_PROOF MAESTRO_LEASE_NODE MAESTRO_LEASE_MAIN MAESTRO_SAMPLE_NODE MAESTRO_SAMPLE_MAIN MAESTRO_SAMPLE_RUN MAESTRO_SAMPLE_ATTEMPT MAESTRO_SAMPLE_CHECKOUT; exec sh -c "$test_command") </dev/null >>"$test_log" 2>&1; fi
s=$?; printf 'maestro test exit %s\\n' "$s" >>"$test_log"
if [ "$leased" -eq 1 ]; then
  trap - EXIT
  if ! lease_cli release; then exit 127; fi
  unset MAESTRO_LEASE_ID MAESTRO_LEASE_PROOF MAESTRO_LEASE_NODE MAESTRO_LEASE_MAIN
fi
unset MAESTRO_SAMPLE_NODE MAESTRO_SAMPLE_MAIN MAESTRO_SAMPLE_RUN MAESTRO_SAMPLE_ATTEMPT MAESTRO_SAMPLE_CHECKOUT
exec "$@"`;

/**
 * The worker argv behind a role's `prepare` commands. They run first, in the run's cwd
 * and outside the runtime's sandbox, so a docs role with read-only sources can still have
 * them compiled (Mix touches stale sources while it compiles). A failure ends the attempt
 * with that command's exit code and the worker never starts.
 */
export function withPrepare(argv: string[], prepare: string[], logPath: string, testCommand?: string, kinds?: ("setup" | "prepare")[]): string[] {
  if (!prepare.length && testCommand === undefined) return argv;
  const entries = prepare.map((command, index) => ({ kind: kinds?.[index] ?? "prepare", command }));
  const args = entries.flatMap(({ kind, command }, index) => [kind, String(index), sampleArtifactPath(logPath, index), command]);
  if (testCommand !== undefined) return ["/bin/sh", "-c", TEST_SCRIPT, "maestro-prepare", prepareLogPath(logPath), String(prepare.length), testLogPath(logPath), testCommand, sampleArtifactPath(logPath, prepare.length), ...args, ...argv];
  return ["/bin/sh", "-c", SCRIPT, "maestro-prepare", prepareLogPath(logPath), String(prepare.length), ...args, ...argv];
}

/** True only for argv produced by withPrepare; bare shell workers can use the same shell shape. */
export function isPrepareWrapper(argv: string[]): boolean {
  return argv[0] === "/bin/sh" && argv[1] === "-c" && (argv[2] === SCRIPT || argv[2] === TEST_SCRIPT) && argv[3] === "maestro-prepare";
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
