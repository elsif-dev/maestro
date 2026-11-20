import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../src/config/load.ts";
import { gatePath, gateRepo } from "../helpers/gate.ts";

async function classifier() {
  const mod = await import("../../src/feature/opt-in.ts").catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.classifyPreOptIn, "function", "opt-in.ts must export classifyPreOptIn");
  return mod.classifyPreOptIn as (input: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
}
const epoch = (value: unknown) => typeof value === "number" ? value : Date.parse(String(value));

function enableOptIn(p: ReturnType<typeof gateRepo>, date: string) {
  const configPath = `${p.root}/.maestro/config.yml`;
  const text = execFileSync("git", ["-C", p.root, "show", "HEAD:.maestro/config.yml"], { encoding: "utf8" });
  writeFileSync(configPath, text.replace("auto_approve: []", "auto_approve: [plan]"));
  execFileSync("git", ["-C", p.root, "add", ".maestro/config.yml"]);
  execFileSync("git", ["-C", p.root, "commit", "-qm", "enable plan opt-in"], {
    env: { ...p.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
  });
}

function dateBaseCommit(p: ReturnType<typeof gateRepo>, date: string) {
  execFileSync("git", ["-C", p.root, "commit", "--amend", "--no-edit", "-q"], {
    env: { ...p.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
}

test("F12 S1 committed opt-in classification distinguishes strict, equal, and after boundaries", async () => {
  const p = gateRepo(false);
  try {
    const classify = await classifier();
    const input = { root: p.root, mainCheckout: p.root, featureKey: "demo/F2-gate", stage: "plan", path: gatePath,
      currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env };
    dateBaseCommit(p, "2029-01-01T00:00:00Z");
    enableOptIn(p, "2030-01-01T00:00:00Z");
    const before = await classify(input);
    assert.equal(before.kind, "pre_opt_in", "the valid document commit predates committed opt-in");
    assert.ok(epoch(before.readyAt) < epoch(before.optedInAt));
    const removedStage = await classify({ ...input, currentStages: [] });
    assert.equal(removedStage.kind, "normal", "historical opt-in evidence does not apply after removing the stage from current config");
  } finally { p.store.close(); }
});

test("F12 committed config with this repo's built-in role patches validates and classifies", async () => {
  const p = gateRepo(false);
  try {
    dateBaseCommit(p, "2029-01-01T00:00:00Z");
    const actualConfig = readFileSync(new URL("../../.maestro/config.yml", import.meta.url), "utf8")
      .replace("workflow: {test_command: npm run test:quiet}", "workflow: {test_command: npm run test:quiet, auto_approve: [plan]}");
    writeFileSync(join(p.root, ".maestro/config.yml"), actualConfig);
    mkdirSync(join(p.root, ".maestro/roles"), { recursive: true });
    for (const name of ["reviewer", "dev", "tech-writer"])
      writeFileSync(join(p.root, ".maestro/roles", `${name}.md`), readFileSync(new URL(`../../.maestro/roles/${name}.md`, import.meta.url)));
    execFileSync("git", ["-C", p.root, "add", ".maestro/config.yml", ".maestro/roles"]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "enable plan in real config"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" },
    });
    const classify = await classifier();
    const result = await classify({ root: p.root, mainCheckout: p.root, configSource: join(p.root, ".maestro/config.yml"),
      featureKey: "demo/F2-gate", stage: "plan", path: gatePath, currentStages: ["plan"], roles: ["dev"],
      events: p.store.gateEvents, env: p.env });
    assert.equal(result.kind, "pre_opt_in");
    assert.equal(result.optedInAt, new Date(Date.parse("2030-01-01T00:00:00Z")).toISOString());
  } finally { p.store.close(); }
});

test("F12 historical config still classifies after a referenced prompt is removed", async () => {
  const p = gateRepo(false);
  try {
    dateBaseCommit(p, "2029-01-01T00:00:00Z");
    const actualConfig = readFileSync(new URL("../../.maestro/config.yml", import.meta.url), "utf8")
      .replace("workflow: {test_command: npm run test:quiet}", "workflow: {test_command: npm run test:quiet, auto_approve: [plan]}");
    writeFileSync(join(p.root, ".maestro/config.yml"), actualConfig);
    mkdirSync(join(p.root, ".maestro/roles"), { recursive: true });
    for (const name of ["reviewer", "dev", "tech-writer"])
      writeFileSync(join(p.root, ".maestro/roles", `${name}.md`), readFileSync(new URL(`../../.maestro/roles/${name}.md`, import.meta.url)));
    execFileSync("git", ["-C", p.root, "add", ".maestro/config.yml", ".maestro/roles"]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "enable plan with reviewer prompt"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" },
    });
    execFileSync("git", ["-C", p.root, "rm", ".maestro/roles/reviewer.md"]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "rename historical reviewer prompt"]);
    const result = await (await classifier())({ root: p.root, mainCheckout: p.root,
      configSource: join(p.root, ".maestro/config.yml"), featureKey: "demo/F2-gate", stage: "plan", path: gatePath,
      currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env });
    assert.equal(result.kind, "pre_opt_in");
    assert.equal(result.optedInAt, new Date(Date.parse("2030-01-01T00:00:00Z")).toISOString());
  } finally { p.store.close(); }
});

test("F12 config history follows the main checkout source when the worktree has no config", async () => {
  const feature = gateRepo(false);
  const main = gateRepo(false);
  try {
    dateBaseCommit(feature, "2029-01-01T00:00:00Z");
    execFileSync("git", ["-C", feature.root, "rm", "-f", ".maestro/config.yml"]);
    execFileSync("git", ["-C", feature.root, "commit", "-qm", "worktree uses main config"]);
    dateBaseCommit(main, "2028-01-01T00:00:00Z");
    enableOptIn(main, "2030-01-01T00:00:00Z");
    const classify = await classifier();
    const result = await classify({ root: feature.root, mainCheckout: main.root, configSource: join(main.root, ".maestro/config.yml"),
      featureKey: "demo/F2-gate", stage: "plan", path: gatePath, currentStages: ["plan"], roles: ["dev"],
      events: feature.store.gateEvents, env: feature.env });
    assert.equal(result.kind, "pre_opt_in");
    assert.equal(result.optedInAt, new Date(Date.parse("2030-01-01T00:00:00Z")).toISOString());
  } finally { feature.store.close(); main.store.close(); }
});

test("F12 S1 equal and post-opt-in ready commits stay on the normal critic path", async () => {
  const classify = await classifier();
  for (const date of ["2030-01-01T00:00:00Z", "2031-01-01T00:00:00Z", undefined]) {
    const p = gateRepo(false);
    try {
      const input = { root: p.root, mainCheckout: p.root, featureKey: "demo/F2-gate", stage: "plan", path: gatePath,
        currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env };
      const plan = `${p.root}/${gatePath}`;
      const ready = (await import("node:fs")).readFileSync(plan, "utf8");
      (await import("node:fs")).writeFileSync(plan, "# Not ready\n");
      execFileSync("git", ["-C", p.root, "add", gatePath]);
      dateBaseCommit(p, "2029-01-01T00:00:00Z");
      enableOptIn(p, "2030-01-01T00:00:00Z");
      if (date) {
        (await import("node:fs")).writeFileSync(plan, ready);
        execFileSync("git", ["-C", p.root, "add", gatePath]);
        execFileSync("git", ["-C", p.root, "commit", "-qm", `ready plan ${date}`], {
          env: { ...p.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
        });
      }
      const result = await classify(input);
      assert.equal(result.kind, "normal", date ? `candidate at ${date} is not strictly before opt-in` : "no ready evidence stays normal");
    } finally { p.store.close(); }
  }
});

test("F12 S1 uncommitted opt-in load time defines the strict ready-commit boundary", async () => {
  const classify = await classifier();
  const optInAt = Date.parse("2032-04-05T06:07:08.000Z");
  const readyDates = ["2032-04-05T06:07:07Z", "2032-04-05T06:07:08Z", "2032-04-05T06:07:09Z"] as const;
  for (const [index, readyDate] of readyDates.entries()) {
    const p = gateRepo(false);
    try {
      const planPath = `${p.root}/${gatePath}`;
      const readyText = (await import("node:fs")).readFileSync(planPath, "utf8");
      writeFileSync(planPath, "# Not ready\n");
      execFileSync("git", ["-C", p.root, "add", gatePath]);
      dateBaseCommit(p, "2032-01-01T00:00:00.000Z");

      const { loadConfig, observeAutoApproveLoad } = await import("../../src/config/load.ts") as Record<string, unknown>;
      assert.equal(typeof observeAutoApproveLoad, "function", "config loader must export observeAutoApproveLoad");
      const loaded = (loadConfig as (root: string) => { workflow: Record<string, unknown> })(p.root);
      const config = { ...loaded, workflow: { ...loaded.workflow, auto_approve: ["plan"] } };
      (observeAutoApproveLoad as (cfg: unknown, store: unknown, clock: () => number) => unknown)(config, p.store, () => optInAt);

      writeFileSync(planPath, readyText);
      execFileSync("git", ["-C", p.root, "add", gatePath]);
      execFileSync("git", ["-C", p.root, "commit", "-qm", `ready ${readyDate}`], {
        env: { ...p.env, GIT_AUTHOR_DATE: readyDate, GIT_COMMITTER_DATE: readyDate },
      });
      const result = await classify({ root: p.root, mainCheckout: p.root, featureKey: "demo/F2-gate", stage: "plan", path: gatePath,
        currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env });
      assert.equal(result.kind, index === 0 ? "pre_opt_in" : "normal", `ready commit at ${readyDate}`);
      if (index === 0) assert.equal(result.optedInAt, new Date(optInAt).toISOString());
      assert.equal(p.store.gateEvents.forGate(p.root, "plan", ".maestro/config.yml")
        .find((event) => event.type === "opt_in_load")?.at, optInAt);
    } finally { p.store.close(); }
  }
});

test("F12 S7 schema-invalid committed opt-in history fails closed", async () => {
  const p = gateRepo(false);
  try {
    const classify = await classifier();
    const configPath = `${p.root}/.maestro/config.yml`;
    const invalid = execFileSync("git", ["-C", p.root, "show", "HEAD:.maestro/config.yml"], { encoding: "utf8" })
      .replace("auto_approve: []", "auto_approve: [not-a-stage]");
    writeFileSync(configPath, invalid);
    execFileSync("git", ["-C", p.root, "add", ".maestro/config.yml"]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "invalid opt-in config"]);
    await assert.rejects(Promise.resolve(classify({ root: p.root, mainCheckout: p.root, featureKey: "demo/F2-gate", stage: "plan", path: gatePath,
      currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env })),
    (error: { code?: string }) => error.code === "pre_opt_in_classification");
  } finally { p.store.close(); }
});

test("F12 pre-opt-in classification fails closed when the checkout is shallow", async () => {
  const p = gateRepo(false);
  try {
    dateBaseCommit(p, "2029-01-01T00:00:00Z");
    enableOptIn(p, "2030-01-01T00:00:00Z");
    const shallowRoot = join(p.root, "shallow-clone");
    execFileSync("git", ["clone", "--depth", "1", `file://${p.root}`, shallowRoot], { env: p.env, stdio: ["ignore", "pipe", "pipe"] });
    await assert.rejects((await classifier())({ root: shallowRoot, mainCheckout: shallowRoot,
      configSource: join(shallowRoot, ".maestro/config.yml"), featureKey: "demo/F2-gate", stage: "plan", path: gatePath,
      currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env }),
    (error: { code?: string; message?: string }) => error.code === "pre_opt_in_classification" &&
      error.message?.includes("shallow clone: full history required; run git fetch --unshallow") === true);
  } finally { p.store.close(); }
});

test("F12 rejects a committed config whose YAML top level is not a mapping", async () => {
  const p = gateRepo(false);
  try {
    writeFileSync(`${p.root}/.maestro/config.yml`, "[]\n");
    execFileSync("git", ["-C", p.root, "add", ".maestro/config.yml"]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "malformed config mapping"]);
    await assert.rejects((await classifier())({ root: p.root, mainCheckout: p.root, featureKey: "demo/F2-gate", stage: "plan",
      path: gatePath, currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env }),
    (error: { code?: string }) => error.code === "pre_opt_in_classification");
  } finally { p.store.close(); }
});

test("F12 rejects a committed config whose workflow is not a mapping", async () => {
  const p = gateRepo(false);
  try {
    writeFileSync(`${p.root}/.maestro/config.yml`, "workflow: bad\n");
    execFileSync("git", ["-C", p.root, "add", ".maestro/config.yml"]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "malformed workflow config"]);
    await assert.rejects((await classifier())({ root: p.root, mainCheckout: p.root, featureKey: "demo/F2-gate", stage: "plan",
      path: gatePath, currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env }),
    (error: { code?: string }) => error.code === "pre_opt_in_classification");
  } finally { p.store.close(); }
});

test("F12 S2 classifier finds load evidence under main checkout identity when history root differs", async () => {
  const p = gateRepo(false);
  try {
    const classify = await classifier();
    const mainCheckout = `${p.root}/linked-main`;
    (await import("node:fs")).mkdirSync(mainCheckout);
    const { loadConfig, observeAutoApproveLoad } = await import("../../src/config/load.ts");
    const loaded = loadConfig(p.root);
    const config = { ...loaded, mainCheckout, workflow: { ...loaded.workflow, auto_approve: ["plan"] } };
    (observeAutoApproveLoad as (cfg: unknown, store: unknown, clock: () => number) => void)(config, p.store, () => Date.parse("2030-01-01T00:00:00Z"));
    const planPath = `${p.root}/${gatePath}`;
    writeFileSync(planPath, `${(await import("node:fs")).readFileSync(planPath, "utf8")}\n`);
    execFileSync("git", ["-C", p.root, "add", gatePath]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "ready before load"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2029-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2029-01-01T00:00:00Z" },
    });
    const result = await classify({ root: p.root, mainCheckout, featureKey: "demo/F2-gate", stage: "plan", path: gatePath,
      currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env });
    assert.equal(result.kind, "pre_opt_in");
    assert.equal(p.store.gateEvents.forGate(mainCheckout, "plan", ".maestro/config.yml").length, 1);
  } finally { p.store.close(); }
});

test("F12 S2 first uncommitted opt-in observation is persisted once and survives store restart", async () => {
  const p = gateRepo(false);
  try {
    const observe = await import("../../src/config/load.ts") as Record<string, unknown>;
    assert.equal(typeof observe.observeAutoApproveLoad, "function", "config loader must export the post-validation observer");
    const observer = observe.observeAutoApproveLoad as (config: unknown, store: unknown, clock: () => number) => unknown;
    const config = { ...((await import("../../src/config/load.ts")).loadConfig(p.root)), workflow: { auto_approve: ["plan"] } };
    observer(config, p.store, () => 1_800_000_000_123);
    observer(config, p.store, () => 1_900_000_000_999);
    p.reopen();
    const rows = p.store.gateEvents.forGate(p.root, "plan", ".maestro/config.yml");
    assert.equal(rows.filter((row) => row.type === "opt_in_load").length, 1);
    assert.equal(rows.find((row) => row.type === "opt_in_load")?.at, 1_800_000_000_123);
  } finally { p.store.close(); }
});

test("F12 S3 does not backdate a plan that becomes ready only after its same-commit QA plan changes", async () => {
  const p = gateRepo(false);
  try {
    const classify = await classifier();
    const input = { root: p.root, mainCheckout: p.root, featureKey: "demo/F2-gate", stage: "plan", path: gatePath,
      currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env };
    const planPath = `${p.root}/${gatePath}`;
    const qaPath = `${p.root}/.maestro/docs/features/demo/F2-gate/qa-plan.md`;
    const plan = `${(await import("node:fs")).readFileSync(planPath, "utf8")}\n### Task 2. Verify gate\n**Role:** dev\n**Tier:** sol\n**Wave:** 2\n**Depends on:** 1\n**Files:** test/gate.test.ts\n**Covers:** S1\n`;
    const qa = (ids: string[]) => `# QA Plan\n**Status:** Draft\n\n## Scenarios\n\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n${ids.map((id) => `| ${id} | Scenario ${id} | F2 | automated | n | test/gate.test.ts: validates ${id} |`).join("\n")}\n\n## Risk areas\nNone.\n`;
    writeFileSync(planPath, plan);
    writeFileSync(qaPath, qa(["S1", "S2"]));
    execFileSync("git", ["-C", p.root, "add", gatePath, ".maestro/docs/features/demo/F2-gate/qa-plan.md"]);
    execFileSync("git", ["-C", p.root, "commit", "--amend", "--no-edit", "-q"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2029-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2029-01-01T00:00:00Z" },
    });
    enableOptIn(p, "2030-01-01T00:00:00Z");
    writeFileSync(qaPath, qa(["S1"]));
    execFileSync("git", ["-C", p.root, "add", ".maestro/docs/features/demo/F2-gate/qa-plan.md"]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "QA snapshot now matches plan"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2031-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2031-01-01T00:00:00Z" },
    });
    assert.deepEqual((await import("../../src/feature/check.ts")).checkPath(p.root, gatePath, ["dev"]), [],
      "the current QA plan makes the unchanged plan ready");
    const result = await classify(input);
    assert.equal(result.kind, "normal", "the plan commit fails against its historical QA sibling");
  } finally { p.store.close(); }
});

test("F12 S3 gate_start alone preserves its earliest pre-opt-in time", async () => {
  const p = gateRepo(false);
  try {
    const classify = await classifier();
    const input = { root: p.root, mainCheckout: p.root, featureKey: "demo/F2-gate", stage: "plan", path: gatePath,
      currentStages: ["plan"], roles: ["dev"], events: p.store.gateEvents, env: p.env };
    writeFileSync(`${p.root}/${gatePath}`, "# Not ready\n");
    execFileSync("git", ["-C", p.root, "add", gatePath]);
    dateBaseCommit(p, "2029-01-01T00:00:00Z");
    enableOptIn(p, "2030-01-01T00:00:00Z");
    p.store.gateEvents.appendOnce({ key: "demo/F2-gate", stage: "plan", path: gatePath, version: 1,
      type: "gate_start", unique_key: "old-start", at: Date.parse("2029-06-01T00:00:00Z"), data: { revision_hash: "old" } });
    const withStart = await classify(input);
    assert.equal(withStart.kind, "pre_opt_in");
    assert.equal(epoch(withStart.readyAt), Date.parse("2029-06-01T00:00:00Z"));
    p.store.gateEvents.appendOnce({ key: "demo/F2-gate", stage: "plan", path: gatePath, version: 1,
      type: "gate_start", unique_key: "later-start", at: Date.parse("2031-06-01T00:00:00Z"), data: { revision_hash: "later" } });
    const repeated = await classify(input);
    assert.equal(epoch(repeated.readyAt), Date.parse("2029-06-01T00:00:00Z"), "later submissions do not replace earliest start evidence");
  } finally { p.store.close(); }
});

test("F12 S7 classification errors are typed and fail closed", async () => {
  const classify = await classifier();
  await assert.rejects(Promise.resolve(classify({ root: "/missing/repository", mainCheckout: "/missing/repository", featureKey: "f", stage: "plan",
    path: gatePath, currentStages: ["plan"], roles: [], events: { forGate() { throw new Error("store read failed"); } }, env: {} })),
  (error: { code?: string }) => error.code === "pre_opt_in_classification");
});

test("F5 S4 pre-opt-in wait uses the persisted ready instant and labels its source", async () => {
  const p = gateRepo(false);
  try {
    dateBaseCommit(p, "2029-01-01T00:00:00Z");
    enableOptIn(p, "2030-01-01T00:00:00Z");
    const now = () => Date.parse("2031-01-01T00:00:00Z");
    const { stepFeatureGate } = await import("../../src/feature/gate.ts");
    const opened = await stepFeatureGate({ root: p.root, path: p.path, ref: p.ref, config: loadConfig(p.root, p.env),
      store: p.store, dispatch: p.dispatch, now, env: p.env });
    assert.equal(opened.action, "pre_opt_in_ask");
    const { featureGateVerdict, featureApprove } = await import("../../src/feature/surface.ts");
    const verdict = await featureGateVerdict({ store: p.store, env: p.env, now }, p.root, p.path, "approve", "Ready before opt-in.");
    assert.equal(verdict.ready_at, "2029-01-01T00:00:00.000Z");
    assert.equal(verdict.source, "pre-opt-in ask");
    p.env.GIT_COMMITTER_DATE = "2032-01-01T00:00:00Z";
    p.env.GIT_AUTHOR_DATE = p.env.GIT_COMMITTER_DATE;
    const result = await featureApprove(p.root, p.env, p.path, ["dev"]);
    const events = p.store.gateEvents.forGate("demo/F2-gate", "plan", gatePath);
    assert.equal(events.some((event) => event.type === "gate_start" && event.data.revision_hash === opened.revision_hash), false);
    const wait = events.find((event) => event.type === "gate_wait");
    assert.ok(result.commit);
    assert.equal(wait?.data.cohort, "human-path");
    assert.equal(wait?.data.revision_hash, opened.revision_hash);
    assert.equal(wait?.data.ready_at, verdict.ready_at);
    assert.equal(wait?.data.ready_source, "ready_commit");
    assert.equal(wait?.data.approval_commit, result.commit);
    assert.equal(wait?.data.approval_at, "2032-01-01T00:00:00.000Z");
    assert.equal(wait?.data.wait_ms, Date.parse("2032-01-01T00:00:00Z") - Date.parse(String(verdict.ready_at)));
  } finally { p.store.close(); }
});
