/**
 * Planned API (src/lease/match.ts), per architecture.md "## Interfaces":
 *
 *   type ConfiguredCommand = { kind: "setup" | "prepare" | "test"; command: string };
 *   function matchHeavyCommand(raw: string, configured: ConfiguredCommand[]):
 *     | { matched: false; wrapped: boolean }
 *     | { matched: true; commands: ConfiguredCommand[]; background: boolean };
 *   function configuredCommands(config: Config): ConfiguredCommand[];
 *
 * Neither exists yet (Task 2). This file's import fails at load until then.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchHeavyCommand, configuredCommands } from "../../src/lease/match.ts";

const configured = [{ kind: "test" as const, command: "npm run test:quiet" }];

function matchedCommands(result: ReturnType<typeof matchHeavyCommand>): string[] {
  if (!result.matched) return [];
  return result.commands.map((c) => c.command);
}

test("F10 S1 matches the exact configured command through whitespace, env prefix, and a leading cd", () => {
  for (const command of [
    "npm run test:quiet",
    "npm   run  test:quiet",
    "  npm run test:quiet  ",
    "FOO=1 npm run test:quiet",
    "FOO=1 BAR=2 npm run test:quiet",
    "cd x && npm run test:quiet",
  ]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, command);
    assert.deepEqual(matchedCommands(result), ["npm run test:quiet"], command);
  }
});

test("F10 S1 rejects lookalikes that are not exact shell words of the configured command", () => {
  for (const command of [
    "npm test",
    "npm run test:quiet extra",
    "npm run test:quiet -- --grep x",
    '"npm run test:quiet"',
    "time npm run test:quiet",
    "bash -lc 'npm run test:quiet'",
    "bash -c \"npm run test:quiet\"",
    "echo $(npm run test:quiet)",
    "echo npm run test:quiet",
  ]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, false, command);
  }
});

test("F10 S1 an already-wrapped lease exec -- invocation is not a match and is reported wrapped", () => {
  for (const command of [
    "maestro lease exec -- npm run test:quiet",
    "node bin.ts lease exec -- npm run test:quiet",
    "lease exec -- npm run test:quiet",
  ]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, false, command);
    assert.equal(result.wrapped, true, command);
  }
  const ordinary = matchHeavyCommand("npm run test:quiet", configured);
  assert.equal(ordinary.matched, true);
  if (ordinary.matched) assert.equal((ordinary as { wrapped?: boolean }).wrapped, undefined);
});

test("F10 S1 does not treat lease exec -- words in a later segment as an already-wrapped invocation", () => {
  const result = matchHeavyCommand("echo lease && exec -- rm -rf /tmp", [
    { kind: "test", command: "exec -- rm -rf /tmp" },
  ]);
  assert.equal(result.matched, true);
  if (result.matched) assert.deepEqual(matchedCommands(result), ["exec -- rm -rf /tmp"]);
});

test("F10 S1 && is never itself a background terminator, but a trailing single & backgrounds the whole list", () => {
  for (const command of ["npm run test:quiet &", "cd x && npm run test:quiet &", "npm run test:quiet && echo hi &"]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, command);
    if (result.matched) assert.equal(result.background, true, command);
  }
  for (const command of ["echo hi & npm run test:quiet", "cd x && npm run test:quiet", "npm run test:quiet"]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, command);
    if (result.matched) assert.equal(result.background, false, command);
  }
});

test("F10 S1 a foreground match after a completed backgrounded list may still be rewritten", () => {
  const result = matchHeavyCommand("echo hi & npm run test:quiet", configured);
  assert.equal(result.matched, true);
  if (result.matched) {
    assert.equal(result.background, false);
    assert.deepEqual(matchedCommands(result), ["npm run test:quiet"]);
  }
});

test("F10 S1 a second distinct configured command is remembered in segment order", () => {
  const two = [{ kind: "test" as const, command: "npm run test:quiet" }, { kind: "setup" as const, command: "npm run setup" }];
  const result = matchHeavyCommand("npm run setup && npm run test:quiet", two);
  assert.equal(result.matched, true);
  if (result.matched) assert.deepEqual(matchedCommands(result), ["npm run setup", "npm run test:quiet"]);
});

test("F10 S1 configuredCommands always includes test_command, setup_command when set, and every role prepare entry", () => {
  const withoutSetup = configuredCommands({ workflow: { test_command: "npm run test:quiet" }, roles: {} } as never);
  assert.deepEqual(withoutSetup, [{ kind: "test", command: "npm run test:quiet" }]);

  const withEverything = configuredCommands({
    workflow: { test_command: "npm   run  test:quiet", setup_command: "npm ci" },
    roles: {
      dev: { prepare: ["npm run build", "npm run lint"] },
      explorer: {},
    },
  } as never);
  assert.deepEqual(withEverything, [
    { kind: "test", command: "npm run test:quiet" },
    { kind: "setup", command: "npm ci" },
    { kind: "prepare", command: "npm run build" },
    { kind: "prepare", command: "npm run lint" },
  ]);
});

test("F10 S1 matchHeavyCommand is pure: the same raw and configured produce equal results", () => {
  const a = matchHeavyCommand("npm run test:quiet &", configured);
  const b = matchHeavyCommand("npm run test:quiet &", configured);
  assert.deepEqual(a, b);
});

// T296 S3: a single trailing file-like word is allowed, and `raw` reports the words actually
// matched so sampling and sizing can key off the real invocation rather than the configured text.
test("S3 a single trailing file argument matches and is reported as raw", () => {
  const mix = [{ kind: "test" as const, command: "mix test" }];
  const result = matchHeavyCommand("mix test test/foo_test.exs", mix);
  assert.equal(result.matched, true);
  if (!result.matched) return;
  assert.equal(result.commands[0]!.command, "mix test");
  assert.equal(result.commands[0]!.raw, "mix test test/foo_test.exs");
  const withPath = matchHeavyCommand("mix test test/foo_test.exs --trace", mix);
  assert.equal(withPath.matched, false, "two extra words are not a file argument");
});

test("S3 the file-argument allowance does not loosen the existing lookalike rejections", () => {
  // Regression pin: the lookalikes table above stays unchanged, and in particular a non-file
  // trailing word or a bare single word must not start matching.
  for (const command of ["npm run test:quiet extra", "npm run test:quiet -- --grep x", "test/foo_test.exs"]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, false, command);
  }
});

test("S3 an already-wrapped lease exec --attach invocation (with or without a tool-use id) is reported wrapped", () => {
  for (const command of [
    "lease exec --attach 7 -- npm run test:quiet",
    "lease exec --attach 7 --tool-use-id x -- npm run test:quiet",
  ]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, false, command);
    assert.equal(result.wrapped, true, command);
  }
  for (const command of ["maestro lease exec -- npm run test:quiet", "lease exec --tool-use-id x -- npm run test:quiet"]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, false, command);
    assert.equal(result.wrapped, true, command);
  }
});

// Regression: dedup must key on the actual raw invocation, not just kind+configured command,
// so two distinct file-argument invocations of the same configured command are not collapsed
// into one match (the hook must check coverage for each one separately).
test("S3 two distinct file-argument invocations of the same configured command both appear in commands, keyed by raw", () => {
  const mix = [{ kind: "test" as const, command: "mix test" }];
  const result = matchHeavyCommand("mix test test/a_test.exs && mix test test/b_test.exs", mix);
  assert.equal(result.matched, true);
  if (!result.matched) return;
  assert.deepEqual(result.commands.map((c) => c.raw), ["mix test test/a_test.exs", "mix test test/b_test.exs"]);
});

// #335: the `&` inside a `2>&1` / `&>` redirection is not a background terminator.
test("#335 an & inside a redirection (2>&1, >&2, &>, &>>) does not background the list", () => {
  for (const command of [
    "npm run test:quiet && echo ok 2>&1 | tail -60",
    "npm run test:quiet && echo ok >&2",
    "npm run test:quiet && echo ok &> out.log",
    "npm run test:quiet && echo ok &>> out.log",
    "npm run test:quiet && cat <&3",
  ]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, command);
    if (result.matched) assert.equal(result.background, false, command);
  }
  const bg = matchHeavyCommand("npm run test:quiet && echo ok 2>&1 &", configured);
  assert.equal(bg.matched, true);
  if (bg.matched) assert.equal(bg.background, true);
});

// #335 review: `&>` / `&>>` start a redirection, so the heavy command before them still matches,
// foreground, with its own raw.
test("#335 a heavy command redirected with &> or &>> still matches, foreground, as itself", () => {
  for (const command of ["npm run test:quiet &> out.log", "npm run test:quiet &>> out.log", "npm run test:quiet&>/tmp/out"]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, command);
    if (!result.matched) continue;
    assert.equal(result.background, false, command);
    assert.deepEqual(result.commands.map(c => c.raw), ["npm run test:quiet"], command);
  }
});

// #341: a heavy segment that carries its own redirection still matches, as itself without the redirection.
test("#341 a heavy command with its own redirection still matches, foreground, as itself", () => {
  for (const command of [
    "npm run test:quiet > out.log",
    "npm run test:quiet >out.log",
    "npm run test:quiet >> out.log",
    "npm run test:quiet 2>&1",
    "npm run test:quiet 2> err.log",
    "npm run test:quiet 2>err.log 1>&2",
    "npm run test:quiet > out.log 2>&1",
    "npm run test:quiet </dev/null",
    "npm run test:quiet >| out.log",
    "> out.log npm run test:quiet",
    "npm run test:quiet 2>&1 | tail -60",
    "cd x && npm run test:quiet > out.log 2>&1",
  ]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, command);
    if (!result.matched) continue;
    assert.equal(result.background, false, command);
    assert.deepEqual(result.commands.map(c => c.raw), ["npm run test:quiet"], command);
  }
  const bg = matchHeavyCommand("npm run test:quiet > out.log 2>&1 &", configured);
  assert.equal(bg.matched, true);
  if (bg.matched) assert.equal(bg.background, true);
});

test("#341 a file-scoped heavy command with its own redirection still matches as itself", () => {
  const mix = [{ kind: "test" as const, command: "mix test" }];
  for (const command of ["mix test test/foo_test.exs 2>&1", "mix test test/foo_test.exs > out.log 2>&1 | tail -5"]) {
    const result = matchHeavyCommand(command, mix);
    assert.equal(result.matched, true, command);
    if (result.matched) assert.deepEqual(result.commands.map(c => c.raw), ["mix test test/foo_test.exs"], command);
  }
});

test("#341 a quoted > is an argument, not a redirection", () => {
  for (const command of ['npm run test:quiet ">" out.log', "npm run test:quiet '2>&1'"]) {
    assert.equal(matchHeavyCommand(command, configured).matched, false, command);
  }
});

// #341 review: here-doc strip form, process-substitution targets and {var} descriptors.
test("#341 <<-, a spaced process-substitution target and {fd}> still match as the command itself", () => {
  for (const command of [
    "npm run test:quiet <<- EOF\nbody\nEOF",
    "npm run test:quiet <<- 'EOF'",
    "npm run test:quiet << EOF",
    "npm run test:quiet <<< 'input'",
    "npm run test:quiet <> /dev/tty",
    "npm run test:quiet > >(tee out.log)",
    "npm run test:quiet > >(cat test/foo_test.exs)",
    "npm run test:quiet 2> >(grep -v 'a (b)' >&2)",
    "npm run test:quiet {fd}>/tmp/out",
  ]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, command);
    if (!result.matched) continue;
    assert.deepEqual(result.commands.map(c => c.raw), ["npm run test:quiet"], command);
  }
  for (const command of ['npm run test:quiet "2">out.log', '"2">out.log npm run test:quiet', "npm run test:quiet \\> out.log", "npm run test:quiet <(echo x)"]) {
    assert.equal(matchHeavyCommand(command, configured).matched, false, command);
  }
});

test("#341 review: >>& is not a descriptor duplication, so its & is a terminator", () => {
  const result = matchHeavyCommand("npm run test:quiet >>&1", configured);
  assert.equal(result.matched, true);
  if (result.matched) assert.equal(result.background, true);
});

test("#341 review: an escaped quote inside a process substitution does not end it early", () => {
  assert.equal(matchHeavyCommand('npm run test:quiet > >(echo "a\\"b") extra', configured).matched, false);
  const result = matchHeavyCommand('npm run test:quiet > >(echo "a\\"b)")', configured);
  assert.equal(result.matched, true);
  if (result.matched) assert.deepEqual(result.commands.map(c => c.raw), ["npm run test:quiet"]);
});

// #341 queue review: a command or parameter substitution is one word, spaces and all.
test("#341 a $(...) or ${...} redirect target is dropped whole; a trailing comment is not a word", () => {
  for (const command of [
    "npm run test:quiet > $(date +%s).log",
    "npm run test:quiet >$(echo /tmp/out.log)",
    "npm run test:quiet > ${LOG_DIR:-/tmp/x y}/out.log 2>&1",
    "npm run test:quiet > $(echo \"a ) b\").log",
    "npm run test:quiet > out.log # note",
    "npm run test:quiet # note",
  ]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, command);
    if (result.matched) assert.deepEqual(result.commands.map(c => c.raw), ["npm run test:quiet"], command);
  }
  for (const command of ["echo $(npm run test:quiet)", "npm run test:quiet $(echo a b)", "npm run test:quiet a#b"]) {
    assert.equal(matchHeavyCommand(command, configured).matched, false, command);
  }
});

// #348: a here-document body is input, not commands; the line after its delimiter is a command again.
test("#348 here-doc body lines are not tokenized as commands", () => {
  for (const command of [
    "npm run test:quiet <<EOF\nnpm run test:quiet &\nEOF",
    "npm run test:quiet <<'EOF'\nnpm run test:quiet &\nEOF",
    'npm run test:quiet <<"E O"\nnpm run test:quiet &\nE O',
    "npm run test:quiet <<-EOF\n\tnpm run test:quiet &\n\tEOF",
    "npm run test:quiet <<A <<B\nnpm run test:quiet &\nA\nnpm run test:quiet &\nB",
    "npm run test:quiet <<EOF\r\nnpm run test:quiet &\r\nEOF\r\n",
  ]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, command);
    if (result.matched) assert.equal(result.background, false, command);
  }
  // A body line that merely contains the delimiter, or is the delimiter with leading tabs under plain <<, does not end it.
  const unterminated = matchHeavyCommand("npm run test:quiet <<EOF\n EOF\n\tEOF\nnpm run test:quiet &\nEOF", configured);
  assert.equal(unterminated.matched, true);
  if (unterminated.matched) assert.equal(unterminated.background, false);
  // Only a body made of a heavy command does not match on its own.
  assert.equal(matchHeavyCommand("cat <<EOF\nnpm run test:quiet\nEOF", configured).matched, false);
});

test("#348 the here-doc's own line and the line after its delimiter still count", () => {
  const own = matchHeavyCommand("npm run test:quiet <<EOF &\nbody\nEOF", configured);
  assert.equal(own.matched, true);
  if (own.matched) assert.equal(own.background, true);
  const after = matchHeavyCommand("cat <<EOF\nbody\nEOF\nnpm run test:quiet &", configured);
  assert.equal(after.matched, true);
  if (after.matched) assert.equal(after.background, true);
  const piped = matchHeavyCommand("cat <<EOF | npm run test:quiet\nbody\nEOF", configured);
  assert.equal(piped.matched, true);
  // <<< is a one-word here-string, so the next line is a command.
  const herestring = matchHeavyCommand("cat <<< EOF\nnpm run test:quiet &", configured);
  assert.equal(herestring.matched, true);
  if (herestring.matched) assert.equal(herestring.background, true);
});

// #348 review: a here-doc whose terminator the matcher cannot find must not hide the rest of the script.
test("#348 an unterminated or unrecognized here-doc fails closed", () => {
  for (const command of [
    "cat << \\\nEOF\nbody\nEOF\nnpm run test:quiet &\n",
    "cat <<EOF\r\nbody\r\nEOF\r\nnpm run test:quiet &\r\n",
    "cat <<EOF\nbody\nnpm run test:quiet &\n",
  ]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, JSON.stringify(command));
    if (result.matched) assert.equal(result.background, true, JSON.stringify(command));
  }
});

test("#348 review: an unquoted or double-quoted backslash-newline is a line continuation", () => {
  for (const command of ["npm \\\nrun test:quiet", "npm run \"test:\\\nquiet\""]) {
    const result = matchHeavyCommand(command, configured);
    assert.equal(result.matched, true, JSON.stringify(command));
    if (result.matched) assert.deepEqual(result.commands.map(c => c.raw), ["npm run test:quiet"], JSON.stringify(command));
  }
});
