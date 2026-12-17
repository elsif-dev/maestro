import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { main } from "../../src/cli/main.ts";
import { loadConfig } from "../../src/config/load.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { tierIndex } from "../../src/config/merge.ts";
import { ConfigError, envVar } from "../../src/config/schema.ts";
import { makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { BASE, makeRepo, repoWith } from "./helpers.ts";

test("S31 env reads stay in the approved boundaries and daemon inputs are passed explicitly", () => {
  const src = join(process.cwd(), "src");
  const files: string[] = [];
  const visit = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name.name);
      if (name.isDirectory()) visit(path);
      else if (name.name.endsWith(".ts")) files.push(path);
    }
  };
  visit(src);
  const cliBootstraps = new Set([join(src, "cli", "bin.ts"), join(src, "cli", "main.ts")]);
  const forbidden = files.filter((path) => !["config", "runner", "runtimes/opencode-plugin"].some((allowed) => path.includes(`${join(src, allowed)}/`)) && !cliBootstraps.has(path))
    .filter((path) => /process\.env/.test(readFileSync(path, "utf8")));
  assert.deepEqual(forbidden, []);
  for (const path of cliBootstraps) {
    const source = readFileSync(path, "utf8").split("\n").filter(line => !line.trimStart().startsWith("//"));
    assert.equal(source.filter(line => /process\.env/.test(line)).length, 1, `${path} must read env only at bootstrap`);
  }
  for (const path of [...cliBootstraps, join(src, "cli", "context.ts")]) {
    const source = readFileSync(path, "utf8");
    assert.match(source, /ensureMcpDaemon\s*\(/, `${path} must start the daemon`);
    assert.match(source, /daemonHostDefaults\s*\(\s*(?:io\.)?env\s*\)/,
      `${path} must derive daemon host defaults from the passed env`);
    assert.match(source, /ensureMcpDaemon\s*\(\s*\{\s*env\s*(?::|,)/,
      `${path} must pass env explicitly to ensureMcpDaemon`);
  }
  const lifecycle = readFileSync(join(src, "mcp", "daemon-lifecycle.ts"), "utf8");
  assert.match(lifecycle, /env\.XDG_STATE_HOME/);
  assert.match(lifecycle, /env\.MAESTRO_MCP_URL/);
  assert.match(lifecycle, /\bport\s*:/);
  for (const name of ["daemon-lifecycle.ts", "daemon.ts", "headers-helper.ts", "hook-routes.ts"]) {
    assert.doesNotMatch(readFileSync(join(src, "mcp", name), "utf8"), /process\s*\.\s*env/);
  }
});

function errorsOf(repo: string): string[] {
  try {
    loadConfig(repo);
  } catch (e) {
    assert.ok(e instanceof ConfigError, String(e));
    return e.messages;
  }
  assert.fail("expected ConfigError");
}

function errors(config: string, local?: string, extra?: Record<string, string>): string[] {
  return errorsOf(repoWith(config, local, extra));
}

test("S5: loads with defaults and preserves tier order", () => {
  const cfg = loadConfig(repoWith(BASE));
  assert.deepEqual(cfg.tiers.map((t) => t.name), ["free", "sonnet", "opus"]);
  assert.equal(cfg.multiplexer, "none");
  assert.equal(cfg.issue_tracker, undefined);
  assert.deepEqual(cfg.docs_paths, ["docs/**", "**/*.md", ".maestro/docs/**"]);
  assert.deepEqual(cfg.env_passthrough, []);
  assert.deepEqual(cfg.worktree_links, []);
  assert.equal(cfg.default_timeout_min, 60);
  assert.deepEqual(cfg.roles.explorer?.grants, { network: false, writable: [], hooks: false, issues: false });
  assert.equal(cfg.roles.explorer?.prompt, "You explore.");
  assert.equal(cfg.roles.explorer?.name, "explorer");
  assert.equal(cfg.roles.explorer?.worktree, false);
  assert.equal(tierIndex(cfg, "opus"), 2);
  assert.equal(tierIndex(cfg, "nope"), -1);
  assert.ok(cfg.dir.endsWith(".maestro"));
});

test("serve_tab defaults on and local config can override either committed value", () => {
  assert.equal(loadConfig(repoWith(BASE)).serve_tab, true);
  assert.equal(loadConfig(repoWith(BASE, "serve_tab: false\n")).serve_tab, false);
  assert.equal(loadConfig(repoWith(BASE + "serve_tab: false\n", "serve_tab: true\n")).serve_tab, true);
});

test("pr config defaults", () => {
  assert.deepEqual(loadConfig(repoWith(BASE)).pr, {
    max_rounds: 3, rerun_cap: 1, max_passes: 3, interval_s: 30, appear_s: 600, stuck_s: 1800, user_facing_paths: [],
  });
});

test("merge queue config defaults and accepts valid bounds", () => {
  const defaults = loadConfig(repoWith(BASE));
  assert.equal(defaults.version, 1);
  assert.deepEqual(defaults.merge_queue, { batch_size: 4, eta_fallback_s: 1080 });
  assert.ok(Number.isInteger(defaults.merge_queue.batch_size));
  assert.ok(Number.isInteger(defaults.merge_queue.eta_fallback_s));
  const maxBatch = loadConfig(repoWith(BASE + "merge_queue: {batch_size: 8}\n"));
  assert.equal(maxBatch.version, 1);
  assert.deepEqual(maxBatch.merge_queue, { batch_size: 8, eta_fallback_s: 1080 });
  assert.deepEqual(loadConfig(repoWith(BASE + "merge_queue: {batch_size: 1}\n")).merge_queue, { batch_size: 1, eta_fallback_s: 1080 });
  assert.deepEqual(loadConfig(repoWith(BASE + "merge_queue: {eta_fallback_s: 12}\n")).merge_queue, { batch_size: 4, eta_fallback_s: 12 });
});

test("merge queue config rejects invalid values and unknown keys", () => {
  for (const value of [0, 9, 2.5]) {
    assert.ok(errors(BASE + `merge_queue: {batch_size: ${value}}\n`).some((e) => e.includes("merge_queue.batch_size")));
  }
  for (const value of [0, 1.5]) {
    assert.ok(errors(BASE + `merge_queue: {eta_fallback_s: ${value}}\n`).some((e) => e.includes("merge_queue.eta_fallback_s")));
  }
  assert.ok(errors(BASE + "merge_queue: {unexpected: true}\n").some((e) => e.includes("merge_queue") && e.includes("unexpected")));
});

test("S1: featureFlags default merge_queue and auto_merge to true, honor an explicit false, and config.local.yml overrides each independently", () => {
  assert.deepEqual(loadConfig(repoWith(BASE)).featureFlags, { merge_queue: true, auto_merge: true });
  assert.deepEqual(loadConfig(repoWith(BASE + "features: {merge_queue: false}\n")).featureFlags, { merge_queue: false, auto_merge: true });
  assert.deepEqual(
    loadConfig(repoWith(BASE + "features: {merge_queue: false, auto_merge: false}\n", "features: {auto_merge: true}\n")).featureFlags,
    { merge_queue: false, auto_merge: true },
  );
});

test("S1: features resolutions appear in registry order on the loaded Config", () => {
  const cfg = loadConfig(repoWith(BASE));
  assert.deepEqual(cfg.features.map((f) => f.name).sort(), ["auto_merge", "merge_queue"].sort());
  const mq = cfg.features.find((f) => f.name === "merge_queue");
  assert.equal(mq?.value, true);
  assert.equal(mq?.source, "default");
});

test("S2: an invalid features value is a path-qualified ConfigError", () => {
  assert.ok(errors(BASE + "features: {merge_queue: notabool}\n").some((e) => e.includes("features.merge_queue")));
  assert.ok(errors(BASE + "features: {bogus: true}\n").some((e) => e.includes("features") && e.includes("bogus")));
});

test("pr config accepts overrides and keeps other defaults", () => {
  assert.deepEqual(loadConfig(repoWith(BASE + "pr: {max_rounds: 5}\n")).pr, {
    max_rounds: 5, rerun_cap: 1, max_passes: 3, interval_s: 30, appear_s: 600, stuck_s: 1800, user_facing_paths: [],
  });
});

test("pr config loads user-facing path globs", () => {
  assert.deepEqual(loadConfig(repoWith(BASE + 'pr: {user_facing_paths: ["plugin/skills/**"]}\n')).pr.user_facing_paths, ["plugin/skills/**"]);
});

test("pr config rejects non-string and empty user-facing paths", () => {
  assert.ok(errors(BASE + "pr: {user_facing_paths: [42]}\n").some((e) => e.includes("pr.user_facing_paths[0]")));
  assert.ok(errors(BASE + 'pr: {user_facing_paths: [""]}\n').some((e) => e.includes("pr.user_facing_paths[0]")));
});

test("pr config rejects zero with a field-specific error", () => {
  assert.ok(errors(BASE + "pr: {interval_s: 0}\n").some((e) => e.includes("pr.interval_s")));
});

test("tier named watch is reserved", () => {
  const config = BASE.replace("name: free", "name: watch");
  assert.ok(errors(config).some((e) => e.includes("tier name watch is reserved")));
});

test("issues grant parses and defaults to false", () => {
  const cfg = loadConfig(repoWith(BASE.replace("prompt: You explore.", "prompt: You explore.\n    grants: {issues: true}")));
  assert.equal(cfg.roles.explorer?.grants.issues, true);
  assert.equal(loadConfig(repoWith(BASE)).roles.explorer?.grants.issues, false);
});

test("weights give the pool", () => {
  const cfg = loadConfig(repoWith(BASE.replace("    default_tier: sonnet\n", "    weight: heavy\n") + "weights: {heavy: [opus, sonnet]}\n"));
  assert.equal(cfg.roles.explorer?.default_tier, undefined);
  assert.deepEqual(cfg.roles.explorer?.pool, ["opus", "sonnet"]);
  assert.equal(cfg.roles.explorer?.weight, "heavy");
  assert.deepEqual(cfg.weights, { heavy: ["opus", "sonnet"] });
});

test("a single name weight still works and loads as a one-member pool", () => {
  const cfg = loadConfig(repoWith(BASE.replace("    default_tier: sonnet\n", "    weight: heavy\n") + "weights: {heavy: opus}\n"));
  assert.deepEqual(cfg.roles.explorer?.pool, ["opus"]);
  assert.deepEqual(cfg.weights, { heavy: ["opus"] });
});

test("default_tier beats weights", () => {
  const cfg = loadConfig(repoWith(BASE.replace("    prompt: You explore.", "    weight: heavy\n    prompt: You explore.") + "weights: {heavy: opus}\n"));
  assert.equal(cfg.roles.explorer?.default_tier, "sonnet");
  assert.equal(cfg.roles.explorer?.pool, undefined);
});

test("empty pool and duplicate members are rejected", () => {
  assert.ok(errors(BASE + "weights: {heavy: []}\n").some((m) => m.startsWith("config.yml: weights.heavy:")));
  assert.ok(errors(BASE + "weights: {heavy: [sonnet, sonnet]}\n").some((m) => m.startsWith("config.yml: weights.heavy:")));
});

test("unknown member of a pool is reported at its index", () => {
  assert.ok(errors(BASE + "weights: {heavy: [sonnet, nope]}\n").includes("config.yml: weights.heavy[1]: unknown tier nope"));
});

test("a pool partly below the floor loads fine", () => {
  const cfg = loadConfig(
    repoWith(BASE.replace("floor: free", "floor: sonnet").replace("    default_tier: sonnet\n", "    weight: light\n") + "weights: {light: [free, sonnet]}\n"),
  );
  assert.deepEqual(cfg.roles.explorer?.pool, ["free", "sonnet"]);
});

test("a pool entirely below the floor is an error", () => {
  const cfg = BASE.replace("floor: free", "floor: opus").replace("    default_tier: sonnet\n", "    weight: light\n") + "weights: {light: free}\n";
  assert.ok(errors(cfg).includes("config.yml: roles.explorer.weight: light pool (from weights.light) is entirely below its floor opus"));
});

test("a pool of only unknown members is not also reported as entirely below the floor", () => {
  const cfg = BASE.replace("floor: free", "floor: opus").replace("    default_tier: sonnet\n", "    weight: light\n") + "weights: {light: nope}\n";
  const msgs = errors(cfg);
  assert.deepEqual(msgs, ["config.yml: weights.light: unknown tier nope"]);
});

test("local weight causing a role to fall below its floor is attributed to local config", () => {
  const cfg = BASE.replace("floor: free", "floor: opus").replace("    default_tier: sonnet\n", "    weight: light\n") + "weights: {light: opus}\n";
  assert.deepEqual(errors(cfg, "weights: {light: free}\n"), [
    "config.local.yml: roles.explorer.weight: light pool (from weights.light) is entirely below its floor opus",
  ]);
});

test("unknown tier in weights", () => {
  assert.ok(errors(BASE + "weights: {light: nope}\n").includes("config.yml: weights.light: unknown tier nope"));
});

test("with no weights key, a weighted role gets the derived pool", () => {
  const cfg = loadConfig(repoWith(BASE.replace("    default_tier: sonnet\n", "    weight: heavy\n")));
  assert.deepEqual(cfg.weights, { light: ["free"], standard: ["free", "sonnet"], heavy: ["sonnet"] });
  assert.deepEqual(cfg.roles.explorer?.pool, ["sonnet"]);
});

test("with weights set for only some keys, the rest stay unset", () => {
  const cfg = loadConfig(repoWith(BASE.replace("    default_tier: sonnet\n", "    weight: heavy\n") + "weights: {light: free}\n"));
  assert.deepEqual(cfg.weights, { light: ["free"] });
  assert.equal(cfg.roles.explorer?.pool, undefined);
  assert.equal(cfg.roles.explorer?.default_tier, undefined);
});

test("prompt_append appends after a blank line", () => {
  const cfg = loadConfig(repoWith(BASE.replace("    prompt: You explore.", "    prompt: You explore.\n    prompt_append: More.")));
  assert.equal(cfg.roles.explorer?.prompt, "You explore.\n\nMore.");
});

test("prompt_append_file appends", () => {
  const cfg = loadConfig(repoWith(BASE.replace("    prompt: You explore.", "    prompt: You explore.\n    prompt_append_file: roles/x.md"), undefined, { "roles/x.md": "More." }));
  assert.equal(cfg.roles.explorer?.prompt, "You explore.\n\nMore.");
});

test("both append fields", () => {
  const cfg = BASE.replace("    prompt: You explore.", "    prompt: You explore.\n    prompt_append: More.\n    prompt_append_file: roles/x.md");
  assert.ok(errors(cfg).includes("config.yml: roles.explorer.prompt_append: give prompt_append or prompt_append_file, not both"));
});

test("missing prompt_append_file", () => {
  const cfg = BASE.replace("    prompt: You explore.", "    prompt: You explore.\n    prompt_append_file: roles/x.md");
  assert.ok(errors(cfg).includes("config.yml: roles.explorer.prompt_append_file: roles/x.md not found"));
});

test(".maestro/docs/** is always a docs path", () => {
  const cfg = loadConfig(repoWith(BASE + "docs_paths: [.maestro/docs/**]\n"));
  assert.deepEqual(cfg.docs_paths, [".maestro/docs/**"]);
});

test("host_commands loads on a write role with network", () => {
  const cfg = loadConfig(repoWith(BASE.replace("prompt: You explore.", "prompt: x\n    grants: {network: true, host_commands: [mix test *]}").replace("access: read", "access: write")));
  assert.deepEqual(cfg.roles.explorer?.grants.host_commands, ["mix test *"]);
});

test("prepare loads on a docs role and is absent by default", () => {
  assert.equal(loadConfig(repoWith(BASE)).roles.explorer?.prepare, undefined);
  const cfg = loadConfig(repoWith(BASE.replace("prompt: You explore.", "prompt: x\n    prepare: [mix compile, MIX_ENV=test mix compile]").replace("access: read", "access: docs")));
  assert.deepEqual(cfg.roles.explorer?.prepare, ["mix compile", "MIX_ENV=test mix compile"]);
});

test("an empty prepare command is rejected", () => {
  assert.deepEqual(errors(BASE.replace("prompt: You explore.", "prompt: x\n    prepare: [\"  \"]").replace("access: read", "access: docs")), [
    "config.yml: roles.explorer.prepare[0]: is empty",
  ]);
});

test("workflow.setup_command is optional, trimmed, and rejects an empty command", () => {
  assert.equal(loadConfig(repoWith(BASE)).workflow.setup_command, undefined);
  const configured = loadConfig(repoWith(`${BASE}\nworkflow:\n  setup_command: "  npm ci  "\n`));
  assert.equal(configured.workflow.setup_command, "npm ci");
  assert.deepEqual(errors(`${BASE}\nworkflow:\n  setup_command: "  "\n`), [
    "config.yml: workflow.setup_command: must be a non-empty string",
  ]);
});

test("host_commands loads on a docs role with network", () => {
  const cfg = loadConfig(repoWith(BASE.replace("prompt: You explore.", "prompt: x\n    grants: {network: true, host_commands: [mix test *]}").replace("access: read", "access: docs")));
  assert.deepEqual(cfg.roles.explorer?.grants.host_commands, ["mix test *"]);
});

test("S6: local file overrides one field of a tier", () => {
  const cfg = loadConfig(repoWith(BASE, `tiers:\n  - name: sonnet\n    context: 1000\n`));
  const t = cfg.tiers.find((x) => x.name === "sonnet")!;
  assert.equal(t.context, 1000);
  assert.deepEqual(t.models, ["claude-sonnet-5"]);
  assert.equal(t.price?.input, 2);
});

test("local file can add a tier and set multiplexer", () => {
  const cfg = loadConfig(
    repoWith(BASE, `multiplexer: cmux\ntiers:\n  - {name: mine, runtime: codex, models: [x], context: 10, before: free}\n`),
  );
  assert.deepEqual(cfg.tiers.map((t) => t.name), ["mine", "free", "sonnet", "opus"]);
  assert.equal(cfg.multiplexer, "cmux");
});

test("herdr is a valid multiplexer and unknown names list all choices", () => {
  assert.equal(loadConfig(repoWith(BASE, "multiplexer: herdr\n")).multiplexer, "herdr");
  assert.ok(errors(BASE, "multiplexer: tmux\n").some(message => message.includes("known: cmux, herdr, none")));
});

test("github issue tracker loads from committed config", () => {
  const cfg = loadConfig(repoWith(BASE + "issue_tracker: {kind: github, repo: owner/name}\n"));
  assert.deepEqual(cfg.issue_tracker, { kind: "github", repo: "owner/name" });
});

test("committed issue tracker accepts none and github without a repo", () => {
  assert.deepEqual(loadConfig(repoWith(BASE + "issue_tracker: {kind: none}\n")).issue_tracker, { kind: "none" });
  assert.deepEqual(loadConfig(repoWith(BASE + "issue_tracker: {kind: github}\n")).issue_tracker, { kind: "github" });
});

test("issue tracker validates repository and kind", () => {
  assert.ok(errors(BASE + "issue_tracker: {kind: github, repo: nope}\n").includes(
    "config.yml: issue_tracker.repo: must be owner/name",
  ));
  assert.ok(errors(BASE + "issue_tracker: {kind: gitlab}\n").includes(
    "config.yml: issue_tracker.kind: unknown issue tracker gitlab; known: github, none",
  ));
});

test("local config can set issue tracker and multiplexer", () => {
  const cfg = loadConfig(repoWith(BASE, "issue_tracker: {kind: github, repo: owner/name}\nmultiplexer: herdr\n"));
  assert.deepEqual(cfg.issue_tracker, { kind: "github", repo: "owner/name" });
  assert.equal(cfg.multiplexer, "herdr");
});

test("local issue tracker accepts none and github without a repo", () => {
  const committed = BASE + "issue_tracker: {kind: github, repo: owner/name}\n";
  assert.deepEqual(loadConfig(repoWith(committed, "issue_tracker: {kind: none}\n")).issue_tracker, { kind: "none" });
  assert.deepEqual(loadConfig(repoWith(committed, "issue_tracker: {kind: github}\n")).issue_tracker, { kind: "github" });
  assert.ok(errors(BASE, "issue_tracker: {kind: github, repo: bad}\n").includes(
    "config.local.yml: issue_tracker.repo: must be owner/name",
  ));
  assert.ok(errors(BASE, "issue_tracker: {kind: gitlab}\n").includes(
    "config.local.yml: issue_tracker.kind: unknown issue tracker gitlab; known: github, none",
  ));
});

test("local tier with no anchor goes on top of the ladder (end of list)", () => {
  const cfg = loadConfig(repoWith(BASE, `tiers:\n  - {name: mine, runtime: codex, models: [x], context: 10}\n`));
  assert.deepEqual(cfg.tiers.map((t) => t.name), ["free", "sonnet", "opus", "mine"]);
});

test("prompt_file is resolved relative to .maestro/", () => {
  const cfg = loadConfig(
    repoWith(BASE.replace("prompt: You explore.", "prompt_file: roles/explorer.md"), undefined, {
      "roles/explorer.md": "File prompt text\n",
    }),
  );
  assert.equal(cfg.roles.explorer?.prompt, "File prompt text\n");
});

test("S8: validation messages", () => {
  const cases: [string, string, string][] = [
    ["unknown floor", BASE.replace("floor: free", "floor: nope"), "config.yml: roles.explorer.floor: unknown tier nope"],
    ["unknown default", BASE.replace("default_tier: sonnet", "default_tier: nope"), "config.yml: roles.explorer.default_tier: unknown tier nope"],
    ["default below floor", BASE.replace("floor: free", "floor: opus"), "config.yml: roles.explorer.default_tier: sonnet is below its floor opus"],
    ["both prompts", BASE.replace("prompt: You explore.", "prompt: x\n    prompt_file: a.md"), "config.yml: roles.explorer: give prompt or prompt_file, not both"],
    ["no prompt on a custom role", BASE.replace("  explorer:", "  custom:").replace("    prompt: You explore.\n", ""), "config.yml: roles.custom: missing prompt or prompt_file"],
    ["bad access", BASE.replace("access: read", "access: root"), "config.yml: roles.explorer.access: unknown access root; known: read, docs, write"],
    ["worktree with read access", BASE.replace("access: read", "access: read\n    worktree: true"), "config.yml: roles.explorer.worktree: only applies to docs or write access"],
    ["absolute worktree link", BASE + "worktree_links: [/abs]\n", "config.yml: worktree_links[0]: must be a relative path inside the repository"],
    ["parent worktree link", BASE + "worktree_links: [../x]\n", "config.yml: worktree_links[0]: must be a relative path inside the repository"],
    ["root unknown key", BASE + "bogus: 1\n", "config.yml: unknown key bogus"],
    ["tier unknown key", BASE.replace("context: 65536", "context: 65536\n    colour: red"), "config.yml: tiers.free: unknown key colour"],
    ["controller tier", BASE.replace("name: free", "name: controller"), 'config.yml: tiers[0].name: name "controller" is reserved'],
    [
      "dotdot writable",
      BASE.replace("prompt: You explore.", "prompt: x\n    grants: {writable: [../etc]}").replace("access: read", "access: write"),
      "config.yml: roles.explorer.grants.writable[0]: must be a relative path inside the repository",
    ],
    [
      "prepare under read",
      BASE.replace("prompt: You explore.", "prompt: x\n    prepare: [mix compile]"),
      "config.yml: roles.explorer.prepare: only applies to docs or write access",
    ],
    [
      "host_commands under read",
      BASE.replace("prompt: You explore.", "prompt: x\n    grants: {network: true, host_commands: [mix test *]}"),
      "config.yml: roles.explorer.grants.host_commands: only applies to docs or write access",
    ],
    [
      "host_commands without network",
      BASE.replace("prompt: You explore.", "prompt: x\n    grants: {host_commands: [mix test *]}").replace("access: read", "access: write"),
      "config.yml: roles.explorer.grants.host_commands: needs network: true",
    ],
    [
      "host_commands bad pattern",
      BASE.replace("prompt: You explore.", "prompt: x\n    grants: {network: true, host_commands: [\"mix test)\"]}").replace("access: read", "access: write"),
      'config.yml: roles.explorer.grants.host_commands[0]: must be a command pattern such as "mix test *"',
    ],
    ["bad runtime", BASE.replace("runtime: opencode", "runtime: gpt"), "config.yml: tiers.free.runtime: unknown runtime gpt; known: claude, codex, opencode, grok"],
    [
      "price pair",
      BASE.replace("price: {input: 0, output: 0, cache_read: 0, cache_write: 0}", "price: [1, 2]"),
      "config.yml: tiers.free.price: must be a mapping of input, output, cache_read, cache_write[, cache_write_1h]",
    ],
    [
      "price missing key",
      BASE.replace("price: {input: 0, output: 0, cache_read: 0, cache_write: 0}", "price: {input: 0, output: 0, cache_read: 0}"),
      "config.yml: tiers.free.price: missing key cache_write",
    ],
    [
      "price unknown key",
      BASE.replace(
        "price: {input: 0, output: 0, cache_read: 0, cache_write: 0}",
        "price: {input: 0, output: 0, cache_read: 0, cache_write: 0, bogus: 1}",
      ),
      "config.yml: tiers.free.price: unknown key bogus",
    ],
    [
      "price non-numeric",
      BASE.replace("price: {input: 0, output: 0, cache_read: 0, cache_write: 0}", "price: {input: 0, output: 0, cache_read: 0, cache_write: nope}"),
      "config.yml: tiers.free.price.cache_write: must be a number >= 0",
    ],
    [
      "price negative",
      BASE.replace("price: {input: 0, output: 0, cache_read: 0, cache_write: 0}", "price: {input: -1, output: 0, cache_read: 0, cache_write: 0}"),
      "config.yml: tiers.free.price.input: must be a number >= 0",
    ],
    ["model singular", BASE.replace("models: [local/x]", "model: local/x\n    models: [local/x]"), "config.yml: tiers.free.model: not supported; use models: [local/x]"],
    ["version", BASE.replace("version: 1", "version: 2"), "config.yml: version: unsupported version 2; this maestro reads 1"],
    [
      "ref no price",
      BASE.replace("    price: {input: 2, output: 10, cache_read: 0.2, cache_write: 2.5}\n", ""),
      "config.yml: reference_tier: tier sonnet has no price",
    ],
    ["prompt_file not found", BASE.replace("prompt: You explore.", "prompt_file: nope.md"), "config.yml: roles.explorer.prompt_file: nope.md not found"],
    [
      "prompt_file escape",
      BASE.replace("prompt: You explore.", "prompt_file: ../../../../etc/passwd"),
      "config.yml: roles.explorer.prompt_file: must be relative and inside the repository",
    ],
  ];
  for (const [label, cfg, expected] of cases) {
    const msgs = errors(cfg);
    assert.ok(msgs.includes(expected), `${label}: wanted "${expected}" in ${JSON.stringify(msgs)}`);
  }
});

test("missing version, bad YAML, non-mapping, missing file", () => {
  assert.ok(errors(BASE.replace("version: 1\n", "")).includes("config.yml: version: missing"));
  assert.ok(errors("a: [\n").some((m) => /^config\.yml: not valid YAML: .* \(line \d+\)$/.test(m)));
  assert.deepEqual(errors("- 1\n"), ["config.yml: top level must be a mapping"]);
  assert.deepEqual(errorsOf(makeRepo({})), [".maestro/config.yml is missing; create .maestro/config.yml; see docs/setup.md"]);
});

test("all errors are collected together", () => {
  const cfg = BASE.replace("floor: free", "floor: a").replace("default_tier: sonnet", "default_tier: b") + "bogus: 1\n";
  assert.ok(errors(cfg).length >= 3);
});

test("local errors are prefixed with config.local.yml", () => {
  const msgs = errors(BASE, "bogus: 1\nversion: 3\n");
  assert.ok(msgs.includes("config.local.yml: unknown key bogus"), JSON.stringify(msgs));
  assert.ok(msgs.includes("config.local.yml: version: 3 does not match config.yml's 1"), JSON.stringify(msgs));
});

test("merged-result errors are attributed to the local file", () => {
  const msgs = errors(BASE, "roles:\n  explorer:\n    floor: opus\n");
  assert.ok(msgs.includes("config.local.yml: roles.explorer.default_tier: sonnet is below its floor opus"), JSON.stringify(msgs));
});


test("models: empty list is rejected", () => {
  assert.ok(errors(BASE.replace("    prompt: You explore.", "    models: []\n    prompt: You explore.")).includes(
    "config.yml: roles.explorer.models: must list at least one model",
  ));
});

test("models: unknown tier is reported at its index", () => {
  assert.ok(errors(BASE.replace("    prompt: You explore.", "    models: [nope]\n    prompt: You explore.")).includes(
    "config.yml: roles.explorer.models[0]: unknown tier nope",
  ));
});

test("models: duplicate expanded (tier, model) pair is rejected", () => {
  const cfg = BASE.replace("    prompt: You explore.", "    models: [sonnet, sonnet/claude-sonnet-5]\n    prompt: You explore.");
  assert.ok(errors(cfg).includes("config.yml: roles.explorer.models: duplicate model sonnet/claude-sonnet-5"));
});

test("models: a valid list loads as role.candidates, equal to expand(...), and leaves pool unset", () => {
  const cfg = loadConfig(
    repoWith(BASE.replace("  explorer:", "  custom:").replace("    default_tier: sonnet\n", "").replace("    prompt: You explore.", "    models: [free, sonnet]\n    prompt: You explore.")),
  );
  assert.deepEqual(cfg.roles.custom?.candidates, [
    { tier: "free", model: "local/x" },
    { tier: "sonnet", model: "claude-sonnet-5" },
  ]);
  assert.equal(cfg.roles.custom?.pool, undefined);
});

test("models: a role with default_tier has no candidates", () => {
  const cfg = loadConfig(repoWith(BASE.replace("    prompt: You explore.", "    models: [free]\n    prompt: You explore.")));
  assert.equal(cfg.roles.explorer?.default_tier, "sonnet");
  assert.equal(cfg.roles.explorer?.candidates, undefined);
});

test("models: floor does not apply to an explicit models list", () => {
  const cfg = loadConfig(
    repoWith(
      BASE
        .replace("  explorer:", "  custom:")
        .replace("    floor: free\n", "")
        .replace("    default_tier: sonnet\n", "    floor: sonnet\n")
        .replace("    prompt: You explore.", "    models: [free, sonnet]\n    prompt: You explore."),
    ),
  );
  assert.deepEqual(cfg.roles.custom?.candidates, [
    { tier: "free", model: "local/x" },
    { tier: "sonnet", model: "claude-sonnet-5" },
  ]);
});

test("models: a weight pool entirely below the floor is not an error when the role has an explicit models list", () => {
  const cfg = loadConfig(
    repoWith(
      BASE
        .replace("  explorer:", "  custom:")
        .replace("floor: free", "floor: opus")
        .replace("    default_tier: sonnet\n", "    weight: light\n")
        .replace("    prompt: You explore.", "    models: [sonnet]\n    prompt: You explore.") +
        "weights: {light: [free]}\n",
    ),
  );
  assert.deepEqual(cfg.roles.custom?.candidates, [{ tier: "sonnet", model: "claude-sonnet-5" }]);
});

test("models: weight pool without models expands to candidates at or above the floor, in pool order", () => {
  const cfg = loadConfig(
    repoWith(
      BASE.replace("floor: free", "floor: sonnet").replace("    default_tier: sonnet\n", "    weight: heavy\n") +
        "weights: {heavy: [free, sonnet, opus]}\n",
    ),
  );
  assert.deepEqual(cfg.roles.explorer?.candidates, [
    { tier: "sonnet", model: "claude-sonnet-5" },
    { tier: "opus", model: "claude-opus-5-5" },
  ]);
});


/** Runs `body` with MAESTRO_PORTS_RANGE set to `value` (or unset), restoring it afterwards. */
function withPortsRange<T>(value: string | undefined, body: () => T): T {
  const saved = process.env.MAESTRO_PORTS_RANGE;
  if (value === undefined) delete process.env.MAESTRO_PORTS_RANGE;
  else process.env.MAESTRO_PORTS_RANGE = value;
  try { return body(); } finally {
    if (saved === undefined) delete process.env.MAESTRO_PORTS_RANGE;
    else process.env.MAESTRO_PORTS_RANGE = saved;
  }
}

test("services and ports default", () => {
  const cfg = withPortsRange(undefined, () => loadConfig(repoWith(BASE)));
  assert.deepEqual(cfg.services, {});
  assert.deepEqual(cfg.ports, { range: [20000, 29999], block: 10 });
});

test("MAESTRO_PORTS_RANGE replaces the default port range but not a configured one", () => {
  const cfg = withPortsRange("10000-19999", () => loadConfig(repoWith(BASE)));
  assert.deepEqual(cfg.ports, { range: [10000, 19999], block: 10 });
  const blocked = withPortsRange("10000-19999", () => loadConfig(repoWith(BASE + "ports: {block: 20}\n")));
  assert.deepEqual(blocked.ports, { range: [10000, 19999], block: 20 });
  const configured = withPortsRange("10000-19999", () => loadConfig(repoWith(BASE + "ports: {range: [30000, 30099]}\n")));
  assert.deepEqual(configured.ports, { range: [30000, 30099], block: 10 });
});

test("MAESTRO_PORTS_RANGE must be a valid lo-hi range", () => {
  for (const [value, pattern] of [["10000", /MAESTRO_PORTS_RANGE/], ["a-b", /MAESTRO_PORTS_RANGE/], ["500-599", /MAESTRO_PORTS_RANGE.*1024/], ["10000-10004", /MAESTRO_PORTS_RANGE.*multiple/]] as const) {
    assert.throws(() => withPortsRange(value, () => loadConfig(repoWith(BASE))), (e) => e instanceof ConfigError && pattern.test(e.message), value);
  }
});

test("services and ports parse; envVar maps names", () => {
  const cfg = loadConfig(repoWith(BASE + "services: {web: 3000, my-api: 4000}\nports: {range: [30000, 30099], block: 20}\n"));
  assert.deepEqual(cfg.services, { web: 3000, "my-api": 4000 });
  assert.deepEqual(cfg.ports, { range: [30000, 30099], block: 20 });
  assert.equal(envVar("my-api"), "MY_API_PORT");
  assert.equal(envVar("web"), "WEB_PORT");
});

test("ports config rejects invalid services and ranges", () => {
  const cases: [string, RegExp][] = [
    ["services: {Web: 1}\n", /name/],
    ["services: {web: 70000}\n", /port/],
    ["services: {a-b: 1, a_b: 2}\n", /A_B_PORT/],
    ["ports: {range: [20000, 20004], block: 10}\n", /multiple/],
    ["ports: {range: [500, 600], block: 1}\n", /1024/],
    ["services: {a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9, j: 10, k: 11}\n", /block/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(() => loadConfig(repoWith(BASE + input)), (e) => e instanceof ConfigError && pattern.test(e.message));
  }
});

test("S12: loadConfig resolves Codex home once from the environment", () => {
  const prior = process.env.CODEX_HOME;
  process.env.CODEX_HOME = "/tmp/maestro-injected-codex-home";
  try { assert.equal(loadConfig(repoWith(BASE)).codexHome, "/tmp/maestro-injected-codex-home"); }
  finally {
    if (prior === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prior;
  }
});

/** Runs `body` with the given env vars set (or unset, for `undefined`), restoring their prior values afterwards. */
function withEnv<T>(vars: Record<string, string | undefined>, body: () => T): T {
  const saved = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return body(); }
  finally { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test("F1 S9: MAESTRO_LEASE_CAPACITY=0 fails config loading with a field-specific ConfigError", () => {
  assert.throws(
    () => withEnv({ MAESTRO_LEASE_CAPACITY: "0" }, () => loadConfig(repoWith(BASE))),
    (e) => e instanceof ConfigError && e.messages.includes('MAESTRO_LEASE_CAPACITY must be a positive integer; got "0"'),
  );
  // Unset and absent both leave leaseCapacity off the loaded Config.
  assert.equal((loadConfig(repoWith(BASE)) as any).leaseCapacity, undefined);
});

test("F1 S9: CLI exits 2 on invalid lease capacity before opening a lease database", async () => {
  const p = makeProject();
  const leaseHome = tempDir("lease-home-");
  let stderr = "";
  const stream = (write: (s: string) => void) => new Writable({ write(chunk, _encoding, done) { write(chunk.toString()); done(); } });
  const code = await main(["status"], {
    cwd: p.root,
    env: { ...p.ctx().env, MAESTRO_LEASE_CAPACITY: "0", MAESTRO_HOME: leaseHome },
    stdout: stream(() => {}),
    stderr: stream((s) => { stderr += s; }),
  });
  assert.equal(code, 2);
  assert.match(stderr, /MAESTRO_LEASE_CAPACITY must be a positive integer; got "0"/);
  assert.equal(existsSync(join(leaseHome, ".maestro", "leases.db")), false);
});

test("F2 S7 rejects invalid lease capacity values before opening the lease store", async () => {
  for (const value of ["0", "-1", "1.5"]) {
    assert.throws(
      () => withEnv({ MAESTRO_LEASE_CAPACITY: value }, () => loadConfig(repoWith(BASE))),
      (e) => e instanceof ConfigError && e.messages.includes(`MAESTRO_LEASE_CAPACITY must be a positive integer; got "${value}"`),
      value,
    );
  }

  const p = makeProject();
  const leaseHome = tempDir("f2-s7-lease-home-");
  let stderr = "";
  const stream = (write: (s: string) => void) => new Writable({ write(chunk, _encoding, done) { write(chunk.toString()); done(); } });
  const code = await main(["status"], {
    cwd: p.root,
    env: { ...p.ctx().env, MAESTRO_LEASE_CAPACITY: "0", MAESTRO_HOME: leaseHome },
    stdout: stream(() => {}),
    stderr: stream((s) => { stderr += s; }),
  });
  assert.equal(code, 2);
  assert.match(stderr, /MAESTRO_LEASE_CAPACITY must be a positive integer; got "0"/);
  assert.equal(existsSync(join(leaseHome, ".maestro", "leases.db")), false);
});

test("F12 S2 config observer is append-once with an injected clock; loadConfig alone stays read-only", async () => {
  const p = (await import("../helpers/gate.ts")).gateRepo(false);
  try {
    const { observeAutoApproveLoad } = await import("../../src/config/load.ts") as Record<string, unknown>;
    assert.equal(typeof observeAutoApproveLoad, "function", "config/load.ts must export observeAutoApproveLoad");
    const config = { ...loadConfig(p.root), workflow: { ...loadConfig(p.root).workflow, auto_approve: ["plan"] } };
    loadConfig(p.root);
    assert.equal(p.store.gateEvents.forGate(p.root, "plan", ".maestro/config.yml").length, 0,
      "plain loadConfig must not persist opt-in observations");
    const observer = observeAutoApproveLoad as (config: unknown, store: unknown, now: () => number) => unknown;
    observer(config, p.store, () => 1_800_000_000_123);
    observer(config, p.store, () => 1_900_000_000_999);
    p.reopen();
    const observations = p.store.gateEvents.forGate(p.root, "plan", ".maestro/config.yml").filter((row) => row.type === "opt_in_load");
    assert.equal(observations.length, 1);
    assert.equal(observations[0]?.at, 1_800_000_000_123);
  } finally { p.store.close(); }
});

test("F12 S2 observer records the actual config source and byte digest, and wraps store failures", async () => {
  const p = (await import("../helpers/gate.ts")).gateRepo(false);
  try {
    const { observeAutoApproveLoad } = await import("../../src/config/load.ts") as Record<string, unknown>;
    const loaded = loadConfig(p.root);
    const config = { ...loaded, workflow: { ...loaded.workflow, auto_approve: ["plan"] } };
    const source = join(config.dir, "config.yml");
    const digest = createHash("sha256").update(readFileSync(source)).digest("hex");
    (observeAutoApproveLoad as (config: unknown, store: unknown, now: () => number) => void)(config, p.store, () => 123);
    const event = p.store.gateEvents.forGate(p.root, "plan", ".maestro/config.yml").find((row) => row.type === "opt_in_load");
    assert.equal(event?.data.source, source);
    assert.equal(event?.data.digest, digest);
    assert.throws(() => (observeAutoApproveLoad as (config: unknown, store: unknown, now: () => number) => void)(config,
      { gateEvents: { appendOnce() { throw new Error("store write failed"); } } }, () => 456),
    (error: { code?: string }) => error.code === "pre_opt_in_classification");
  } finally { p.store.close(); }
});

test("lease database path uses the first non-empty configured home", () => {
  const path = (env: Record<string, string | undefined>) => leaseDbPath(env, () => "/homedir");
  assert.equal(path({ MAESTRO_HOME: "/maestro", HOME: "/home" }), "/maestro/.maestro/leases.db");
  assert.equal(path({ HOME: "/home" }), "/home/.maestro/leases.db");
  assert.equal(path({}), "/homedir/.maestro/leases.db");
  assert.equal(path({ MAESTRO_HOME: "", HOME: "/home" }), "/home/.maestro/leases.db");
  assert.equal(path({ MAESTRO_HOME: "", HOME: "" }), "/homedir/.maestro/leases.db");
});

test("lease_max_wait_s loads from yaml and local config overrides it", () => {
  assert.equal(loadConfig(repoWith(BASE + "lease_max_wait_s: 15\n")).lease_max_wait_s, 15);
  assert.equal(loadConfig(repoWith(BASE + "lease_max_wait_s: 15\n", "lease_max_wait_s: 8\n")).lease_max_wait_s, 8);
  for (const value of [0, -1]) {
    assert.ok(errors(BASE + `lease_max_wait_s: ${value}\n`).some((message) => message.includes("lease_max_wait_s")));
    assert.ok(errors(BASE, `lease_max_wait_s: ${value}\n`).some((message) => message.includes("lease_max_wait_s")));
  }
});

test("S1: subscription budget config accepts supported positive windows and rejects invalid values", () => {
  const cfg = loadConfig(repoWith(BASE + "billing: {codex: {mode: subscription, budget: {tokens: 1000, window: 7d}}}\n"));
  assert.deepEqual((cfg.billing as any).codex.budget, { tokens: 1000, window: "7d" });
  for (const budget of ["{tokens: 0, window: 5h}", "{tokens: 100, window: 1d}"]) {
    assert.ok(errors(BASE + `billing: {codex: {mode: subscription, budget: ${budget}}}\n`).some((e) => e.includes("billing.codex.budget")));
  }
});

// #379: per-tier / per-role worker env.
const TIER_ENV = BASE.replace("    models: [local/x]\n", "    models: [local/x]\n    env: {MIX_OS_CONCURRENCY_LOCK: 0, SHARED: tier}\n");

test("#379 env: tier and role env maps load, scalar values become strings", () => {
  const cfg = loadConfig(repoWith(TIER_ENV.replace("    prompt: You explore.\n", "    prompt: You explore.\n    env: {SHARED: role, FLAG: true}\n")));
  assert.deepEqual(cfg.tiers.find((t) => t.name === "free")?.env, { MIX_OS_CONCURRENCY_LOCK: "0", SHARED: "tier" });
  assert.equal(cfg.tiers.find((t) => t.name === "sonnet")?.env, undefined);
  assert.deepEqual(cfg.roles.explorer?.env, { SHARED: "role", FLAG: "true" });
});

test("#379 env: invalid and sandbox-weakening names are rejected", () => {
  const roleEnv = (body: string) => errors(BASE.replace("    prompt: You explore.\n", `    prompt: You explore.\n    env: ${body}\n`));
  assert.ok(roleEnv("{1BAD: x}").some((m) => /roles\.explorer\.env.*1BAD.*must match/.test(m)), JSON.stringify(roleEnv("{1BAD: x}")));
  assert.ok(roleEnv('{"A-B": x}').some((m) => /A-B.*must match/.test(m)));
  for (const name of ["MAESTRO_RUN_TOKEN", "PATH", "HOME", "LD_PRELOAD", "NODE_OPTIONS", "OPENCODE_CONFIG_CONTENT", "CLAUDE_CODE_SANDBOX", "CODEX_HOME", "IS_SANDBOX", "BASH_ENV", "ZDOTDIR", "ENV"]) {
    const msgs = roleEnv(`{${name}: x}`);
    assert.ok(msgs.some((m) => m.startsWith("config.yml: roles.explorer.env") && m.includes(`${name} is reserved`)), `${name}: ${JSON.stringify(msgs)}`);
  }
  const tierMsgs = errors(BASE.replace("    models: [local/x]\n", "    models: [local/x]\n    env: {PATH: /x}\n"));
  assert.ok(tierMsgs.some((m) => m.includes("tiers.free.env.PATH") && m.includes("PATH is reserved")), JSON.stringify(tierMsgs));
  assert.ok(roleEnv('{A: "x\\u0000y"}').some((m) => /NUL/.test(m)));
  assert.ok(roleEnv("{A: [1]}").some((m) => /roles\.explorer\.env/.test(m)));
});

test("#379 env: credential-looking names are refused in config.yml but allowed in config.local.yml", () => {
  for (const name of ["GH_TOKEN", "OPENAI_API_KEY", "DB_PASSWORD", "AWS_SECRET_ACCESS_KEY", "MY_AUTH", "NPM_CREDENTIALS"]) {
    const msgs = errors(BASE.replace("    prompt: You explore.\n", `    prompt: You explore.\n    env: {${name}: x}\n`));
    assert.ok(msgs.some((m) => m.startsWith("config.yml:") && m.includes(`${name} looks like a credential`)), `${name}: ${JSON.stringify(msgs)}`);
  }
  const tierMsgs = errors(BASE.replace("    models: [local/x]\n", "    models: [local/x]\n    env: {GH_TOKEN: x}\n"));
  assert.ok(tierMsgs.some((m) => m.includes("GH_TOKEN looks like a credential")), JSON.stringify(tierMsgs));
  const cfg = loadConfig(repoWith(BASE, "roles:\n  explorer:\n    env: {GH_TOKEN: x}\ntiers:\n  - name: free\n    env: {DB_PASSWORD: y}\n"));
  assert.deepEqual(cfg.roles.explorer?.env, { GH_TOKEN: "x" });
  assert.deepEqual(cfg.tiers[0]?.env, { DB_PASSWORD: "y" });
  // config.local.yml still may not weaken the sandbox.
  const local = errors(BASE, "roles:\n  explorer:\n    env: {MAESTRO_RUN_TOKEN: x}\n");
  assert.ok(local.some((m) => m.startsWith("config.local.yml: roles.explorer.env") && m.includes("MAESTRO_RUN_TOKEN is reserved")), JSON.stringify(local));
});

test("#379 env: config.local.yml env merges key by key over config.yml", () => {
  const committed = TIER_ENV.replace("    prompt: You explore.\n", "    prompt: You explore.\n    env: {A: one, B: two}\n");
  const cfg = loadConfig(repoWith(committed, "roles:\n  explorer:\n    env: {B: local, C: three}\ntiers:\n  - name: free\n    env: {SHARED: local}\n"));
  assert.deepEqual(cfg.roles.explorer?.env, { A: "one", B: "local", C: "three" });
  assert.deepEqual(cfg.tiers[0]?.env, { MIX_OS_CONCURRENCY_LOCK: "0", SHARED: "local" });
});
