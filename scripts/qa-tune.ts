#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "../src/store/sqlite.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(tmpdir(), "maestro-qa-tune");
const now = Date.now();
const codexHome = join(dir, "codex");
const fixtureDir = join(repo, "test/fixtures/budget");

// This helper owns this one disposable directory and its sqlite database.
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, ".maestro"), { recursive: true });
execFileSync("git", ["init", "-q", dir]);

writeFileSync(join(dir, ".maestro/config.yml"), `version: 1
tiers:
  - name: claude
    runtime: claude
    models: [claude-sonnet-5]
    context: 200000
    price: {input: 2, output: 10, cache_read: 0.2, cache_write: 2.5}
  - name: codex
    runtime: codex
    models: [gpt-6-codex]
    context: 200000
    price: {input: 2, output: 10, cache_read: 0.2, cache_write: 2.5}
  - name: grok
    runtime: grok
    models: [grok-4.7]
    context: 256000
    price: {input: 3, output: 15, cache_read: 0.75, cache_write: 3}
  - name: free-opencode
    runtime: opencode
    models: [opencode/big-pickle]
    context: 131072
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
billing:
  claude: {mode: subscription}
  codex: {mode: subscription}
  grok:
    mode: subscription
    budget: {tokens: 2000000, window: 7d}
  opencode: {mode: api}
agents: [explorer]
roles:
  explorer:
    description: Sign-off fixture role.
    access: read
    floor: claude
    default_tier: claude
    prompt: Fixture role.
`);

const claudeLog = join(dir, "claude.jsonl");
let claudeReset = 0;
const claude = readFileSync(join(fixtureDir, "claude.jsonl"), "utf8")
  .replace(/"resetsAt":\d+/g, () => {
    const reset = Math.floor((now + (claudeReset++ % 2 === 0 ? 2 * 60 * 60_000 : 5 * 24 * 60 * 60_000)) / 1000);
    return `"resetsAt":${reset}`;
  });
writeFileSync(claudeLog, claude);

const local = new Date(now);
const year = String(local.getFullYear());
const month = String(local.getMonth() + 1).padStart(2, "0");
const day = String(local.getDate()).padStart(2, "0");
const sessionId = "qa-tune";
const rollout = join(codexHome, "sessions", year, month, day, `rollout-qa-${sessionId}.jsonl`);
mkdirSync(dirname(rollout), { recursive: true });
let codexReset = 0;
const codexObservedAt = new Date(now - 60_000).toISOString();
const codexLog = readFileSync(join(fixtureDir, "codex.jsonl"), "utf8")
  .replace(/"timestamp":"[^"]+"/g, `"timestamp":"${codexObservedAt}"`)
  .replace(/"resets_at":\d+/g, () =>
    `"resets_at":${Math.floor((now + (codexReset++ % 2 === 0 ? 2 * 60 * 60_000 : 5 * 24 * 60 * 60_000)) / 1000)}`);
writeFileSync(rollout, codexLog);

const store = openStore(join(dir, ".maestro", "maestro.db"));
const run = (id: string, runtime: string, model: string, logPath: string, launchedAt: number) => {
  store.insertRun({
    id, role: "explorer", requested_tier: runtime, label: id, tags: {}, brief_path: "",
    checkout: dir, cwd: dir, timeout_s: 60, deadline_at: now, created_at: launchedAt, status: "done",
    concluded_at: now,
  });
  store.insertAttempt({
    run_id: id, n: 1, tier: runtime, runtime, model, argv: [], env: {}, mux: "none",
    launched_at: launchedAt, started_at: launchedAt, ended_at: now, exit_code: 0,
    ...(runtime === "codex" ? { session_id: sessionId } : {}),
    ...(runtime === "grok" ? { tokens: { input: 100000, output: 0, cache_read: 0, cache_write: 0 } } : {}),
    log_path: logPath,
  });
};
run("qa-claude", "claude", "claude-sonnet-5", claudeLog, now - 3_000);
run("qa-codex", "codex", "gpt-6-codex", rollout, now - 2_000);
run("qa-grok", "grok", "grok-4.7", join(dir, "grok.jsonl"), now - 1_000);
copyFileSync(join(fixtureDir, "empty.jsonl"), join(dir, "grok.jsonl"));
store.close();

const cli = join(repo, "src/cli/bin.ts");
console.log(`cd ${dir} && CODEX_HOME=${codexHome} ${process.execPath} ${cli} tune --dry-run --json`);
console.log(`cd ${dir} && CODEX_HOME=${codexHome} ${process.execPath} ${cli} balance-agents --dry-run --json`);
console.log(`cd ${dir} && CODEX_HOME=${codexHome} ${process.execPath} ${cli} tune --dry-run`);
