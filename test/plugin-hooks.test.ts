import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { ROLE_PREAMBLE } from "../src/inbox/framing.ts";

const hooksPath = new URL("../plugin/hooks/hooks.json", import.meta.url);

test("controller plugin hooks remind after tool calls and prompts, without Stop", () => {
  const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>>;
  };
  for (const event of ["PostToolUse", "UserPromptSubmit"]) {
    const command = hooks.hooks[event]?.[0]?.hooks[0];
    assert.ok(command?.command.includes("_inbox-pending --controller"));
    assert.equal(command.timeout, 10);
    // An older `maestro` on PATH exits 2 on the unknown command, which PostToolUse would feed to the model.
    assert.ok(command.command.endsWith("2>/dev/null || true"));
  }
  assert.equal("Stop" in hooks.hooks, false);
});

test("role preamble mentions inbox reminders", () => {
  assert.ok(ROLE_PREAMBLE.includes("may remind you"));
});

test("F10 S12 controller plugin registers Bash lease hook that tolerates stale CLIs", () => {
  const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout: number }> }>> };
  const entry = hooks.hooks.PreToolUse?.find((candidate) => candidate.matcher === "Bash");
  assert.ok(entry, "Bash PreToolUse matcher");
  const hook = entry.hooks[0]!;
  assert.equal(hook.timeout, 5);
  assert.equal(hook.command, "maestro _lease-hook || true");
  for (const event of ["SessionStart", "PostToolUse", "UserPromptSubmit"]) assert.ok(hooks.hooks[event]);
});


test("F10 S12 plugin lease hook exits 0 when _lease-hook is unknown (stale CLI)", () => {
  const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>> };
  const command = hooks.hooks.PreToolUse?.find((candidate) => candidate.matcher === "Bash")?.hooks[0]?.command;
  assert.equal(command, "maestro _lease-hook || true");
  const root = mkdtempSync(join(tmpdir(), "maestro-stale-hook-"));
  try {
    const bin = join(root, "bin");
    const home = join(root, "home");
    const maestroHome = join(root, "maestro");
    const claudeConfig = join(root, "claude");
    const script = join(bin, "maestro");
    mkdirSync(bin, { recursive: true });
    mkdirSync(home); mkdirSync(maestroHome); mkdirSync(claudeConfig);
    writeFileSync(script, "#!/bin/sh\necho 'unknown command _lease-hook' >&2\nexit 2\n");
    chmodSync(script, 0o755);
    const result = spawnSync("/bin/sh", ["-c", command], {
      encoding: "utf8",
      env: { ...process.env, PATH: bin, HOME: home, CLAUDE_CONFIG_DIR: claudeConfig, MAESTRO_HOME: maestroHome },
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
