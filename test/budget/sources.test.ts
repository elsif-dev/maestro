import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../../src/store/sqlite.ts";
import { budgetSourceFor } from "../../src/budget/registry.ts";
import { windowHours } from "../../src/budget/source.ts";
import { tempDir } from "../helpers/tmp.ts";

const fixture = (name: string) => new URL(`../fixtures/budget/${name}`, import.meta.url);
const NOW = 1_792_620_000_000;

function seeded(runtime: string, name: string, sessionId?: string, endedAt = NOW) {
  const dir = tempDir("maestro-budget-source-");
  const log = join(dir, name);
  copyFileSync(fixture(name), log);
  const store = openStore(join(dir, "maestro.db"));
  store.insertRun({ id: "r", role: "dev", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: dir, cwd: dir,
    timeout_s: 60, deadline_at: NOW + 1000, created_at: NOW - 1000, status: "done", concluded_at: endedAt });
  store.insertAttempt({ run_id: "r", n: 1, tier: "t", runtime, model: "m", argv: [], env: {}, mux: "none", launched_at: NOW - 1000,
    ended_at: endedAt, exit_code: 0, session_id: sessionId, log_path: log });
  return { dir, store };
}

test("S7: Claude observation remains dated at the supplying attempt's ended_at", async () => {
  const endedAt = NOW - 60 * 60_000;
  const { store } = seeded("claude", "claude.jsonl", undefined, endedAt);
  try {
    const result = await budgetSourceFor("claude", {}).capture(store, {}, undefined, NOW);
    assert.equal(result?.at, endedAt);
  } finally { store.close(); }
});

test("S1: registry selects provider sources and a generic configured source", async () => {
  assert.equal(budgetSourceFor("claude", {}).runtime, "claude");
  assert.equal(budgetSourceFor("codex", {}).runtime, "codex");
  const s = openStore(join(tempDir("maestro-budget-generic-"), "db"));
  try {
    const grok = budgetSourceFor("grok", { grok: { mode: "subscription", budget: { tokens: 100, window: "5h" } } });
    assert.deepEqual(await grok.capture(s, {}, undefined, NOW), {
      runtime: "grok", source: "configured", at: NOW, windows: [{ name: "5h", usedPct: 0, resetsAt: null }],
    });
  } finally { s.close(); }
});

test("S1: configured rolling usage is clamped and uses the selected window", async () => {
  const { store } = seeded("grok", "empty.jsonl");
  store.insertRun({ id: "old", role: "dev", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: "c", cwd: "c",
    timeout_s: 60, deadline_at: NOW, created_at: NOW - 1, status: "done" });
  store.insertAttempt({ run_id: "old", n: 1, tier: "t", runtime: "grok", model: "m", argv: [], env: {}, mux: "none",
    launched_at: NOW - 1000, ended_at: NOW, exit_code: 0, log_path: "unused",
    tokens: { input: 80, output: 40, cache_read: 0, cache_write: 0 } });
  try {
    const source = budgetSourceFor("grok", { grok: { mode: "subscription", budget: { tokens: 100, window: "7d" } } });
    assert.deepEqual((await source.capture(store, {}, undefined, NOW))?.windows, [{ name: "7d", usedPct: 1, resetsAt: null }]);
    assert.equal(windowHours("43m"), 43 / 60);
  } finally { store.close(); }
});

test("S2: Claude uses the latest usable rate-limit event and normalized windows", async () => {
  const { store } = seeded("claude", "claude.jsonl");
  try {
    assert.deepEqual(await budgetSourceFor("claude", {}).capture(store, {}, undefined, NOW), {
      runtime: "claude", source: "cli", at: NOW,
      windows: [{ name: "5h", usedPct: 0.2, resetsAt: 1_792_632_600_000 }, { name: "7d", usedPct: 0.68, resetsAt: 1_792_623_600_000 }],
    });
  } finally { store.close(); }
});

test("S2: Claude falls back to an older attempt when the newest has no rate-limit event", async () => {
  const { dir, store } = seeded("claude", "empty.jsonl");
  const olderLog = join(dir, "claude-older.jsonl");
  copyFileSync(fixture("claude.jsonl"), olderLog);
  store.insertRun({ id: "older", role: "dev", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: dir, cwd: dir,
    timeout_s: 60, deadline_at: NOW - 500, created_at: NOW - 2000, status: "done", concluded_at: NOW - 1000 });
  store.insertAttempt({ run_id: "older", n: 1, tier: "t", runtime: "claude", model: "m", argv: [], env: {}, mux: "none",
    launched_at: NOW - 2000, ended_at: NOW - 1000, exit_code: 0, log_path: olderLog });
  try {
    assert.deepEqual(await budgetSourceFor("claude", {}).capture(store, {}, undefined, NOW), {
      runtime: "claude", source: "cli", at: NOW - 1000,
      windows: [{ name: "5h", usedPct: 0.2, resetsAt: 1_792_632_600_000 }, { name: "7d", usedPct: 0.68, resetsAt: 1_792_623_600_000 }],
    });
  } finally { store.close(); }
});

test("S1: configured budget rejects a non-finite or non-positive token budget", async () => {
  const s = openStore(join(tempDir("maestro-budget-badtokens-"), "db"));
  try {
    for (const tokens of [0, -5, NaN, Infinity]) {
      const src = budgetSourceFor("grok", { grok: { mode: "subscription", budget: { tokens, window: "5h" } } });
      assert.equal(await src.capture(s, {}, undefined, NOW), null);
    }
  } finally { s.close(); }
});

test("S2: Claude discards windows with a non-finite usedPct, a string field, or a non-positive resetsAt", async () => {
  const { dir, store } = seeded("claude", "empty.jsonl");
  const log = join(dir, "empty.jsonl");
  writeFileSync(log, `${JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: { unifiedWindows: {
      five_hour: { utilization: "0.2", resetsAt: 1792632600 },
      seven_day: { utilization: 0.68, resetsAt: -5 },
    } },
  })}\n`);
  try {
    assert.equal(await budgetSourceFor("claude", {}).capture(store, {}, undefined, NOW), null);
  } finally { store.close(); }
});

test("S2: Claude keeps a valid window and clamps usedPct when a sibling window is invalid", async () => {
  const { dir, store } = seeded("claude", "empty.jsonl");
  const log = join(dir, "empty.jsonl");
  writeFileSync(log, `${JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: { unifiedWindows: {
      five_hour: { utilization: 0.2, resetsAt: 0 },
      seven_day: { utilization: 1.5, resetsAt: 1792623600 },
    } },
  })}\n`);
  try {
    assert.deepEqual(await budgetSourceFor("claude", {}).capture(store, {}, undefined, NOW), {
      runtime: "claude", source: "cli", at: NOW,
      windows: [{ name: "7d", usedPct: 1, resetsAt: 1_792_623_600_000 }],
    });
  } finally { store.close(); }
});

test("S2: Claude missing, malformed and empty telemetry fail open", async () => {
  for (const name of ["claude-garbled.jsonl", "empty.jsonl"]) {
    const { store } = seeded("claude", name);
    try { assert.equal(await budgetSourceFor("claude", {}).capture(store, {}, undefined, NOW), null); }
    finally { store.close(); }
  }
  const store = openStore(join(tempDir("maestro-budget-missing-"), "db"));
  try { assert.equal(await budgetSourceFor("claude", {}).capture(store, {}, undefined, NOW), null); }
  finally { store.close(); }
});

test("S2: Codex matches session id under injected home and uses newest token_count", async () => {
  const { dir, store } = seeded("codex", "empty.jsonl", "00000000-0000-4000-8000-000000000001");
  const home = join(dir, "codex-home");
  const sessions = join(home, "sessions", "2026", "10", "26");
  mkdirSync(sessions, { recursive: true });
  copyFileSync(fixture("codex.jsonl"), join(sessions, "rollout-2026-10-26T10-00-21-00000000-0000-4000-8000-000000000001.jsonl"));
  try {
    assert.deepEqual(await budgetSourceFor("codex", {}).capture(store, {}, home, NOW), {
      runtime: "codex", source: "cli", at: Date.parse("2026-10-26T10:01:00.000Z"),
      windows: [{ name: "5h", usedPct: 0.25, resetsAt: 1_792_632_600_000 }, { name: "7d", usedPct: 0.7, resetsAt: 1_792_623_600_000 }],
    });
  } finally { store.close(); }
});

test("S2/S12: Codex absent home, unmatched session and malformed rollout return null", async () => {
  const { dir, store } = seeded("codex", "empty.jsonl", "00000000-0000-4000-8000-000000000002");
  const home = join(dir, "codex-home");
  const sessions = join(home, "sessions", "2026", "10", "26");
  mkdirSync(sessions, { recursive: true });
  copyFileSync(fixture("codex.jsonl"), join(sessions, "rollout-2026-10-26T10-00-21-00000000-0000-4000-8000-000000000003.jsonl"));
  try {
    const source = budgetSourceFor("codex", {});
    assert.equal(await source.capture(store, {}, undefined, NOW), null);
    assert.equal(await source.capture(store, {}, home, NOW), null);
    copyFileSync(fixture("codex-garbled.jsonl"), join(sessions, "rollout-2026-10-26T10-00-21-00000000-0000-4000-8000-000000000002.jsonl"));
    assert.equal(await source.capture(store, {}, home, NOW), null);
    copyFileSync(fixture("codex-unmatched.jsonl"), join(sessions, "rollout-2026-10-26T10-00-21-00000000-0000-4000-8000-000000000002.jsonl"));
    assert.equal(await source.capture(store, {}, home, NOW), null);
    copyFileSync(fixture("empty.jsonl"), join(sessions, "rollout-2026-10-26T10-00-21-00000000-0000-4000-8000-000000000002.jsonl"));
    assert.equal(await source.capture(store, {}, home, NOW), null);
  } finally { store.close(); }
});

test("S2: Codex discards windows with a string used_percent, negative window_minutes, or non-positive resets_at", async () => {
  const { dir, store } = seeded("codex", "empty.jsonl", "00000000-0000-4000-8000-000000000010");
  const home = join(dir, "codex-home");
  const sessions = join(home, "sessions", "2026", "10", "26");
  mkdirSync(sessions, { recursive: true });
  const rollout = join(sessions, "rollout-2026-10-26T10-00-21-00000000-0000-4000-8000-000000000010.jsonl");
  writeFileSync(rollout, `${JSON.stringify({
    type: "event_msg",
    payload: { type: "token_count", rate_limits: {
      primary: { used_percent: "20", window_minutes: 300, resets_at: 1792632600 },
      secondary: { used_percent: 70.0, window_minutes: -5, resets_at: 0 },
    } },
  })}\n`);
  try {
    assert.equal(await budgetSourceFor("codex", {}).capture(store, {}, home, NOW), null);
  } finally { store.close(); }
});

test("S2: Codex keeps a valid window and clamps used_percent when a sibling window is invalid", async () => {
  const { dir, store } = seeded("codex", "empty.jsonl", "00000000-0000-4000-8000-000000000011");
  const home = join(dir, "codex-home");
  const sessions = join(home, "sessions", "2026", "10", "26");
  mkdirSync(sessions, { recursive: true });
  const rollout = join(sessions, "rollout-2026-10-26T10-00-21-00000000-0000-4000-8000-000000000011.jsonl");
  writeFileSync(rollout, `${JSON.stringify({
    type: "event_msg",
    payload: { type: "token_count", rate_limits: {
      primary: { used_percent: 20, window_minutes: -300, resets_at: 1792632600 },
      secondary: { used_percent: 120.0, window_minutes: 10080, resets_at: 1792623600 },
    } },
  })}\n`);
  try {
    assert.deepEqual(await budgetSourceFor("codex", {}).capture(store, {}, home, NOW), {
      runtime: "codex", source: "cli", at: NOW,
      windows: [{ name: "7d", usedPct: 1, resetsAt: 1_792_623_600_000 }],
    });
  } finally { store.close(); }
});

test("S12: budget sources use injected inputs and never read process.env", async () => {
  const root = new URL("../../src/budget/", import.meta.url);
  const scan = (dir: URL): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
    return entry.isDirectory() ? scan(path) : entry.name.endsWith(".ts") ? [readFileSync(path, "utf8")] : [];
  });
  for (const source of scan(root)) assert.doesNotMatch(source, /\bprocess\.env\b/);
});
