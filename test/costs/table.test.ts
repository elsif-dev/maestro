import { test } from "node:test";
import assert from "node:assert/strict";
import { costRows, costTable } from "../../src/costs/table.ts";
import type { Tokens } from "../../src/costs/price.ts";
import { CONFIG, makeProject } from "../helpers/project.ts";
import type { Project } from "../helpers/project.ts";

const T = (input: number, output = 0, cache_read = 0, cache_write = 0): Tokens => ({ input, output, cache_read, cache_write });
let seq = 0;

type Att = { tier: string; model: string; runtime?: string; tokens?: Tokens };

function addRun(p: Project, o: Att & { tags?: Record<string, string>; created?: number; exit?: number; extra?: Att[] }): string {
  const id = `r${++seq}`;
  const created = o.created ?? Date.UTC(2026, 9, 10);
  p.store.insertRun({
    id, role: "explorer", requested_tier: o.tier, label: "", tags: o.tags ?? {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 60, deadline_at: created + 60_000, created_at: created, status: "done",
  });
  const atts: Att[] = [{ tier: o.tier, model: o.model, runtime: o.runtime, tokens: o.tokens }, ...(o.extra ?? [])];
  atts.forEach((a, i) => {
    p.store.insertAttempt({
      run_id: id, n: i + 1, tier: a.tier, runtime: a.runtime ?? "claude", model: a.model, argv: [], env: {}, mux: "none", log_path: "l",
      exit_code: i === atts.length - 1 ? 0 : (o.exit ?? 1), ...(a.tokens ? { tokens: a.tokens } : {}),
    });
  });
  return id;
}

test("S30/S31/S35: free tier costs 0; saving is the reference price minus cost; rows per tier+model", () => {
  const p = makeProject();
  const cfg = p.ctx().cfg;
  addRun(p, { tier: "free-cloud", model: "opencode/big-pickle", tokens: T(1_000_000, 1_000_000) });
  addRun(p, { tier: "free-cloud", model: "opencode/nemotron-free", tokens: T(10) });
  addRun(p, { tier: "luna", model: "gpt-6-luna", tokens: T(1_000_000, 0, 1_000_000) });
  const rows = costRows(cfg, p.store, { by: "tier" });
  assert.equal(rows.length, 3);
  const free = rows.find((r) => r.model === "opencode/big-pickle")!;
  assert.equal(free.cost, 0);
  assert.equal(free.saving, 12); // sonnet: 1M*2 + 1M*10
  assert.deepEqual(free.tokens, T(1_000_000, 1_000_000));
  const luna = rows.find((r) => r.tier === "luna")!;
  assert.ok(Math.abs(luna.cost! - 0.11) < 1e-9);
  assert.ok(Math.abs(luna.saving! - (2.2 - 0.11)) < 1e-9);
  assert.equal(luna.runs, 1);
  const text = costTable(rows);
  assert.match(text, /free-cloud/);
  assert.match(text, /opencode\/big-pickle/);
  assert.match(text, /1000000/);
});

test("S31: no reference price gives a blank saving", () => {
  const p = makeProject(CONFIG.replace("reference_tier: sonnet\n", ""));
  addRun(p, { tier: "luna", model: "gpt-6-luna", tokens: T(1000) });
  const rows = costRows(p.ctx().cfg, p.store, { by: "tier" });
  assert.notEqual(rows[0]!.cost, null);
  assert.equal(rows[0]!.saving, null);
});

test("S32: an unknown price or tier shows 'unknown'", () => {
  const cfgText = CONFIG.replace("    price: {input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125}\n", "");
  const p = makeProject(cfgText);
  addRun(p, { tier: "luna", model: "gpt-6-luna", tokens: T(1000) });
  addRun(p, { tier: "gone-tier", model: "m", tokens: T(5) });
  const rows = costRows(p.ctx().cfg, p.store, { by: "tier" });
  assert.equal(rows.find((r) => r.tier === "luna")!.cost, null);
  assert.equal(rows.find((r) => r.tier === "luna")!.saving, null);
  assert.equal(rows.find((r) => r.tier === "gone-tier")!.cost, null);
  assert.match(costTable(rows), /unknown/);
});

test("S33: --tag and --since filter; grouping by model and tag", () => {
  const p = makeProject();
  addRun(p, { tier: "sol", model: "gpt-6-sol", tokens: T(100), tags: { plan: "a" }, created: Date.UTC(2026, 9, 1) });
  addRun(p, { tier: "sol", model: "gpt-6-sol", tokens: T(200), tags: { plan: "b" }, created: Date.UTC(2026, 9, 12) });
  addRun(p, { tier: "sol", model: "gpt-6-sol", tokens: T(400), tags: { plan: "b" }, created: Date.UTC(2026, 9, 14) });
  const cfg = p.ctx().cfg;
  assert.equal(costRows(cfg, p.store, { by: "tier", tags: { plan: "b" } })[0]!.tokens.input, 600);
  assert.equal(costRows(cfg, p.store, { by: "tier", since: "2026-10-13" })[0]!.tokens.input, 400);
  assert.equal(costRows(cfg, p.store, { by: "tier", since: "2026-10-13", tags: { plan: "a" } }).length, 0);
  assert.throws(() => costRows(cfg, p.store, { by: "tier", since: "garbage" }), /since/);
  const byTag = costRows(cfg, p.store, { by: "tag:plan" });
  assert.deepEqual(byTag.map((r) => [r.group, r.runs, r.tokens.input]), [["a", 1, 100], ["b", 2, 600]]);
  const byModel = costRows(cfg, p.store, { by: "model" });
  assert.deepEqual(byModel.map((r) => [r.group, r.model]), [["gpt-6-sol", "gpt-6-sol"]]);
});

test("S34: failed attempts count toward tokens and cost, across a fallback", () => {
  const p = makeProject();
  addRun(p, { tier: "free-cloud", model: "opencode/big-pickle", tokens: T(50),
    extra: [{ tier: "sonnet", model: "claude-sonnet-5", tokens: T(1_000_000) }] });
  const rows = costRows(p.ctx().cfg, p.store, { by: "tier" });
  assert.equal(rows.find((r) => r.tier === "free-cloud")!.tokens.input, 50);
  assert.equal(rows.find((r) => r.tier === "sonnet")!.cost, 2);
  assert.equal(rows.find((r) => r.tier === "sonnet")!.saving, 0);
});

test("billing footer only when billing is present", () => {
  const p = makeProject();
  addRun(p, { tier: "sol", model: "gpt-6-sol", tokens: T(1) });
  const rows = costRows(p.ctx().cfg, p.store, { by: "tier" });
  assert.doesNotMatch(costTable(rows), /month/);
  const t = costTable(rows, { openai: { mode: "subscription", plan: "Pro", fee: 200, as_of: "2026-10-01" }, anthropic: { mode: "api" } });
  assert.match(t, /openai: Pro \(\$200\/month\)/);
  assert.doesNotMatch(t, /anthropic/);
});

test("grouping by runtime with share", () => {
  const p = makeProject();
  addRun(p, { tier: "sol", model: "gpt-6-sol", runtime: "codex", tokens: T(1) });
  addRun(p, { tier: "sonnet", model: "claude-sonnet-5", runtime: "codex", tokens: T(2) });
  addRun(p, { tier: "sol", model: "gpt-6-sol", runtime: "codex", tokens: T(3) });
  addRun(p, { tier: "sonnet", model: "claude-sonnet-5", runtime: "claude", tokens: T(4) });

  const rows = costRows(p.ctx().cfg, p.store, { by: "runtime" });
  assert.deepEqual(rows.map(({ group, runs, share }) => [group, runs, share]), [
    ["codex", 3, 75],
    ["claude", 1, 25],
  ]);
  assert.equal(rows.find((r) => r.group === "codex")!.tier, "sol,sonnet");
  assert.equal(rows.find((r) => r.group === "codex")!.model, "gpt-6-sol,claude-sonnet-5");
  assert.match(costTable(rows), /share/);
});

test("runtime share rounds to one decimal in the table", () => {
  const p = makeProject();
  addRun(p, { tier: "sol", model: "gpt-6-sol", runtime: "codex", tokens: T(1) });
  addRun(p, { tier: "sol", model: "gpt-6-sol", runtime: "claude", tokens: T(1) });
  addRun(p, { tier: "sol", model: "gpt-6-sol", runtime: "claude", tokens: T(1) });

  const rows = costRows(p.ctx().cfg, p.store, { by: "runtime" });
  assert.equal(rows.find((r) => r.group === "codex")!.share, 33.3);
  assert.match(costTable(rows), /33\.3%/);
});
