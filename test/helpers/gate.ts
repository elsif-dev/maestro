/*
 * F2 test interface contract:
 * gate-error.ts: GateError(code,message,fields?), serializeGateError(error).
 * gate-doc.ts: revisionHash(text,path?), renderGateAudit(text,events).
 * gate-verdict.ts: parseGateVerdict(reportResult) -> {complete,verdict?}.
 * gate.ts: stepFeatureGate({root,path,ref,authorRunId?,config,store,dispatch,now,env}).
 * dispatch({role,tags,cwd,worktree,detach,brief}) -> {run_id}.
 * store.gateEvents.forGate(key,stage,path), appendOnce({key,stage,path,version,type,unique_key,at,data}).
 * surface.ts: featureGate(ctx,cwd,path,authorRunId?), featureGateVerdict(ctx,cwd,path,verdict,reason), featureApprove(cwd,env,path,roles).
 * CLI: feature gate DOC --author-run ID; feature gate-verdict DOC --verdict V --reason TEXT.
 * MCP: feature_gate {path,author_run_id?}; feature_gate_verdict {path,verdict,reason}.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../../src/store/sqlite.ts";
import type { Run } from "../../src/store/store.ts";
import type { FeatureRef } from "../../src/feature/ref.ts";
import { GATE_BLOCKING_REASONS } from "../../src/feature/gate-verdict.ts";
import { CONFIG } from "./project.ts";
import { initRepo } from "./git.ts";
import { tempDir } from "./tmp.ts";

export const gatePath = ".maestro/docs/features/demo/F2-gate/plan.md";
export const gateKey = "demo/F2-gate";
export const gateDoc = "# Build Plan\n**Status:** Draft\n**Feature:** F2 Gate (#263)\n**PRD:** .maestro/docs/prd/2026-10-20-demo.md@abc1234\n\n## Global constraints\n\nKeep the rollout safe.\n\n## Waves\n\n### Task 1. Build gate\n**Role:** dev\n**Tier:** sol\n**Wave:** 1\n**Depends on:** none\n**Files:** src/feature/gate.ts\n**Covers:** S1\n";
export const gateRef: FeatureRef = { kind: "feature", prd: "demo", prdPath: ".maestro/docs/prd/2026-10-20-demo.md", id: "F2", title: "Gate", slug: "gate", key: gateKey, folder: ".maestro/docs/features/demo/F2-gate", branch: "feat/demo-f2-gate", issue: "263" };
export const gateFixtures = JSON.parse(readFileSync(new URL("../fixtures/gate-verdict.json", import.meta.url), "utf8")) as Record<string, unknown>;
export const blockingReasons = GATE_BLOCKING_REASONS;
export const approval = () => structuredClone(gateFixtures.approval) as Record<string, unknown>;
export const blocking = (reason: string) => structuredClone((gateFixtures.blocking as Record<string, unknown>)[reason]) as Record<string, unknown>;

export function gateRepo(listed = true) {
  const root = tempDir("maestro-gate-");
  initRepo(root);
  execFileSync("git", ["-C", root, "config", "user.name", "t"]);
  execFileSync("git", ["-C", root, "config", "user.email", "t@t"]);
  mkdirSync(join(root, ".maestro/docs/features/demo/F2-gate"), { recursive: true });
  mkdirSync(join(root, ".maestro/docs/prd"), { recursive: true });
  writeFileSync(join(root, gatePath), gateDoc);
  writeFileSync(join(root, ".maestro/docs/features/demo/F2-gate/qa-plan.md"), "# QA Plan\n**Status:** Draft\n\n## Scenarios\n\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n\n## Risk areas\nNone.\n");
  writeFileSync(join(root, ".maestro/docs/features/demo/F2-gate/architecture.md"), "# Architecture\n**Status:** Draft\n**User-visible:** no — internal workflow\n\n## Decisions\nSafe gate.\n\n## Reuse\nStore.\n\n## Interfaces\nStep.\n\n## Data flow\nEvents.\n\n## Failure handling\nRetry.\n\n## Risks\nCrash.\n");
  writeFileSync(join(root, ".maestro/docs/prd/2026-10-20-demo.md"), "# Demo\n**Status:** Approved\n\n## Sub-features\n| Id | Sub-feature | Issue |\n|---|---|---|\n| F2 | Gate | #263 |\n");
  writeFileSync(join(root, ".maestro/config.yml"), CONFIG + "\nworkflow:\n  auto_approve: " + (listed ? "[plan]" : "[]") + "\n");
  execFileSync("git", ["-C", root, "add", "-A"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "init"]);
  const storePath = join(root, ".maestro", "maestro.db");
  let store = openStore(storePath);
  const env = { ...process.env, MAESTRO_HOME: join(root, "home") } as Record<string, string>;
  const authorId = "author-1";
  store.insertRun(fakeRun(root, authorId, "dev", "done"));
  store.insertAttempt({ run_id: authorId, n: 1, tier: "sol", runtime: "codex", model: "fake", argv: [], env: {}, mux: "none", launched_at: 1, log_path: join(root, "author.jsonl") });
  const calls: Array<Record<string, unknown>> = [];
  let serial = 0;
  const dispatch = async (options: Record<string, unknown>) => {
    calls.push(options);
    const run_id = `critic-${++serial}`;
    store.insertRun(fakeRun(root, run_id, "reviewer", "pending", options.tags as Record<string, string>));
    store.insertAttempt({ run_id, n: 1, tier: "sol", runtime: "claude", model: "fake", argv: [], env: {}, mux: "none", launched_at: 2, log_path: join(root, `${run_id}.jsonl`) });
    return { run_id };
  };
  const conclude = (runId: string, status: Run["status"], result: unknown, runtime = "claude") => {
    store.casRun(runId, { status: "pending" }, { status, concluded_at: Date.now(), report: { run_id: runId, status, runtime, result: typeof result === "string" ? result : JSON.stringify(result) } });
  };
  const fixture = { root, path: gatePath, ref: gateRef, store, storePath, env, authorId, calls, dispatch, conclude,
    reopen() { store.close(); store = openStore(storePath); fixture.store = store; } };
  return fixture;
}

function fakeRun(root: string, id: string, role: string, status: Run["status"], tags: Record<string, string> = {}): Run {
  return { id, role, requested_tier: "sol", label: id, tags, brief_path: join(root, `${id}.brief.md`), checkout: root, cwd: root, timeout_s: 60, created_at: 1, status };
}
