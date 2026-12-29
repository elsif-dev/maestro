import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { stringify } from "yaml";
import { main } from "../../src/cli/main.ts";
import { fakeServeHost } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { makeWorkspaceFixture, type WorkspaceFixture } from "../helpers/workspace-fixture.ts";

// `maestro workspace <sub>` must work against a brand-new *-workspace directory before it has
// ever had a .maestro/config.yml of its own — workspace detection is a pre-setup reconnaissance
// step, not a maestro-project-configured one. No test in this file writes a config.yml anywhere.
function workspaceEnv(fixture: WorkspaceFixture): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "", HOME: fixture.root, LANG: "C.UTF-8",
    MAESTRO_MCP_DAEMON: "off", MAESTRO_SERVE_HOST_PORT: "disabled",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  };
}

async function runCli(cwd: string, env: Record<string, string>, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""; let stderr = "";
  const stream = (write: (s: string) => void) => new Writable({ write(chunk, _enc, done) { write(chunk.toString()); done(); } });
  const code = await main(args, {
    cwd, env, ports: { isFree: async () => true }, serveHost: fakeServeHost(),
    stdout: stream((s) => { stdout += s; }), stderr: stream((s) => { stderr += s; }),
  });
  return { code, stdout, stderr };
}

function lineFor(text: string, path: string): string {
  const line = text.split("\n").find((l) => l.includes(path));
  assert.ok(line, `expected a line mentioning ${path} in:\n${text}`);
  return line!;
}

const NOT_CONFIGURED = /\bunconfigured\b|\bnot configured\b|\bneeds configuration\b/i;

// S17: `maestro workspace detect` prints a plain report naming every service and its
// configured state, the skipped non-git child, the proposed order (in order), an explicit
// no-cycle line, and the docs home; `--json` prints the exact DetectResult shape, including
// edge reasons and each service's configured flag.
test("S17 maestro workspace detect prints a plain report and --json prints the DetectResult shape", async () => {
  const fixture = makeWorkspaceFixture();
  assert.equal(existsSync(join(fixture.workspace, ".maestro", "config.yml")), false, "no maestro config.yml anywhere in this test");
  const env = workspaceEnv(fixture);

  const json = await runCli(fixture.workspace, env, ["workspace", "detect", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual(parsed.skipped, ["services/notes"]);
  const byPath = new Map(parsed.services.map((s: { path: string; configured: boolean }) => [s.path, s.configured]));
  assert.deepEqual(byPath, new Map([
    ["services/api", true], ["services/web", true], ["services/shared", false], ["services/worker", false],
  ]));
  assert.deepEqual(parsed.cycle, []);
  assert.equal(parsed.docsHome, join(fixture.workspace, "docs"));
  assert.equal(parsed.controllerCap, 5);
  assert.equal(parsed.diff, undefined, "no prior workspace.yml means no diff field");

  const webToShared = parsed.edges.find((e: { from: string; to: string; kind: string }) => e.from === "services/web" && e.to === "services/shared" && e.kind === "package");
  assert.ok(webToShared);
  assert.match(webToShared.reason, /@acme\/shared/);
  const workerToShared = parsed.edges.find((e: { from: string; to: string; kind: string }) => e.from === "services/worker" && e.to === "services/shared" && e.kind === "package");
  assert.ok(workerToShared);
  assert.match(workerToShared.reason, /@acme\/shared/);
  const webToApi = parsed.edges.find((e: { from: string; to: string; kind: string }) => e.from === "services/web" && e.to === "services/api" && e.kind === "openapi");
  assert.ok(webToApi);
  assert.match(webToApi.reason, /\.\.\/api\/openapi\.yaml/);

  const plain = await runCli(fixture.workspace, env, ["workspace", "detect"]);
  assert.equal(plain.code, 0, plain.stderr);

  assert.doesNotMatch(lineFor(plain.stdout, "services/api"), NOT_CONFIGURED);
  assert.doesNotMatch(lineFor(plain.stdout, "services/web"), NOT_CONFIGURED);
  assert.match(lineFor(plain.stdout, "services/shared"), NOT_CONFIGURED);
  assert.match(lineFor(plain.stdout, "services/worker"), NOT_CONFIGURED);
  assert.match(plain.stdout, /services\/notes/);
  assert.match(plain.stdout, /docs/);

  // Guard against a vacuous pass on an empty order: it must contain exactly the four services,
  // and be providers-first valid (api before web; shared before both web and worker).
  assert.deepEqual([...(parsed.order as string[])].sort(), ["services/api", "services/shared", "services/web", "services/worker"]);
  const orderPosition = new Map((parsed.order as string[]).map((path, index) => [path, index]));
  assert.ok(orderPosition.get("services/api")! < orderPosition.get("services/web")!, "api must precede web");
  assert.ok(orderPosition.get("services/shared")! < orderPosition.get("services/web")!, "shared must precede web");
  assert.ok(orderPosition.get("services/shared")! < orderPosition.get("services/worker")!, "shared must precede worker");

  // The order section must list every proposed-order path, in that same relative sequence.
  const orderSection = plain.stdout.slice(plain.stdout.search(/order/i));
  let cursor = -1;
  for (const path of parsed.order as string[]) {
    const idx = orderSection.indexOf(path, cursor + 1);
    assert.ok(idx > cursor, `order section must list ${path} after the previously-listed services`);
    cursor = idx;
  }

  // An explicit, unambiguous no-cycle line, since this fixture has no cycle.
  assert.match(plain.stdout, /cycle[^\n]*\b(none|empty|no)\b/i);

  // Fix-round: the plain report must also surface at least one dependency reason, naming the
  // producing file/field, alongside the proposed order (mockup 01's "depends on ... (...)" style).
  assert.match(plain.stdout, /depends on services\/api \([^)]*openapi[^)]*\.\.\/api\/openapi\.yaml[^)]*\)/);
  assert.match(plain.stdout, /depends on services\/shared \([^)]*@acme\/shared[^)]*\)/);
});

// Fix-round addition: a brand-new *-workspace directory has no .maestro/config.yml at all when
// `/maestro:configure`'s workspace step first runs; `maestro workspace detect` must still work.
test("S17b maestro workspace detect works against a workspace with no .maestro/config.yml", async () => {
  const fixture = makeWorkspaceFixture();
  assert.equal(existsSync(join(fixture.workspace, ".maestro")), false);
  const result = await runCli(fixture.workspace, workspaceEnv(fixture), ["workspace", "detect", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed.skipped, ["services/notes"]);
});

// Reviewer bounce: a symlinked services/ directory must make `maestro workspace detect` fail
// cleanly (exit 1, a clear stderr message) rather than following the symlink and listing
// whatever external repos happen to live at its target.
test("maestro workspace detect fails cleanly (exit 1) when services/ is a symlink", async () => {
  const fixture = makeWorkspaceFixture();
  const external = tempDir("maestro-external-services-");
  rmSync(fixture.servicesDir, { recursive: true, force: true });
  symlinkSync(external, fixture.servicesDir, "dir");

  const result = await runCli(fixture.workspace, workspaceEnv(fixture), ["workspace", "detect"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /symbolic link/i);
  assert.equal(result.stdout, "");
});

const NO_STACK_TRACE = /\n\s*at \S/;

test("workspace validate-docs-home: ok for a git checkout, rejected (non-zero) for a non-git path", async () => {
  const fixture = makeWorkspaceFixture();
  const env = workspaceEnv(fixture);

  const ok = await runCli(fixture.workspace, env, ["workspace", "validate-docs-home", fixture.workspace]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /\bok\b/);

  const rejected = await runCli(fixture.workspace, env, ["workspace", "validate-docs-home", fixture.root]);
  assert.notEqual(rejected.code, 0);
  assert.match(rejected.stdout, /not inside a git checkout/i);
  assert.doesNotMatch(rejected.stderr, NO_STACK_TRACE);
});

test("workspace validate-docs-home: a relative path resolves against io.cwd, matching the MCP tool", async () => {
  const fixture = makeWorkspaceFixture();
  const env = workspaceEnv(fixture);

  const result = await runCli(fixture.workspace, env, ["workspace", "validate-docs-home", "docs"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /\bok\b/);
});

test("workspace clone <localpath> clones into services/<name> of the given workspace", async () => {
  const fixture = makeWorkspaceFixture();
  const env = workspaceEnv(fixture);

  const result = await runCli(fixture.workspace, env, ["workspace", "clone", fixture.cloneUrl]);
  assert.equal(result.code, 0, result.stderr);
  const destination = join(fixture.workspace, "services", fixture.cloneName);
  assert.match(result.stdout, new RegExp(destination.replace(/[/\\]/g, "[/\\\\]")));
  assert.equal(existsSync(join(destination, ".git")), true);
});

test("workspace commit --plan FILE: invalid JSON is a clean error, no stack trace, no write", async () => {
  const fixture = makeWorkspaceFixture();
  const planFile = join(fixture.root, "plan.json");
  writeFileSync(planFile, "{ not json");

  const result = await runCli(fixture.workspace, workspaceEnv(fixture), ["workspace", "commit", "--plan", planFile]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /invalid --plan/);
  assert.doesNotMatch(result.stderr, NO_STACK_TRACE);
  assert.equal(existsSync(join(fixture.workspace, ".maestro", "workspace.yml")), false);
});

test("workspace commit --plan FILE: invalid plan shape is a clean error, no stack trace, no write", async () => {
  const fixture = makeWorkspaceFixture();
  const planFile = join(fixture.root, "plan.json");
  writeFileSync(planFile, JSON.stringify({ services: [{ path: 1, include: "yes" }], docsHome: 5 }));

  const result = await runCli(fixture.workspace, workspaceEnv(fixture), ["workspace", "commit", "--plan", planFile]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /invalid --plan/);
  assert.doesNotMatch(result.stderr, NO_STACK_TRACE);
  assert.equal(existsSync(join(fixture.workspace, ".maestro", "workspace.yml")), false);
});

test("workspace commit --plan FILE: a valid plan commits workspace.yml and prints the CommitResult summary", async () => {
  const fixture = makeWorkspaceFixture();
  const env = workspaceEnv(fixture);
  const planFile = join(fixture.root, "plan.json");
  writeFileSync(planFile, JSON.stringify({
    services: [
      { path: "services/api", include: true },
      { path: "services/web", include: true },
      { path: "services/shared", include: false },
    ],
    docsHome: "docs",
  }));

  const result = await runCli(fixture.workspace, env, ["workspace", "commit", "--plan", planFile]);
  assert.equal(result.code, 0, result.stderr);
  const workspaceYmlPath = join(fixture.workspace, ".maestro", "workspace.yml");
  assert.equal(existsSync(workspaceYmlPath), true);
  assert.match(result.stdout, new RegExp(workspaceYmlPath.replace(/[/\\]/g, "[/\\\\]")));
  assert.match(result.stdout, /[0-9a-f]{40}/, "stdout must name the commit sha");
  assert.match(result.stdout, /linked:.*services\/api/s);
  assert.match(result.stdout, /linked:.*services\/web/s);
  assert.match(result.stdout, /excluded:.*services\/shared \(declined\)/s);
});

test("workspace commit --plan FILE: prints a warnings line when a removed link file was tracked in the service repo", async () => {
  const fixture = makeWorkspaceFixture();
  const env = workspaceEnv(fixture);
  const includePlanFile = join(fixture.root, "plan-include.json");
  writeFileSync(includePlanFile, JSON.stringify({ services: [{ path: "services/api", include: true }], docsHome: "docs" }));
  const included = await runCli(fixture.workspace, env, ["workspace", "commit", "--plan", includePlanFile]);
  assert.equal(included.code, 0, included.stderr);

  fixture.git(fixture.services.api, "add", "-f", "--", ".maestro/workspace.link");
  fixture.git(fixture.services.api, "commit", "-q", "-m", "force-add link file");

  const excludePlanFile = join(fixture.root, "plan-exclude.json");
  writeFileSync(excludePlanFile, JSON.stringify({ services: [{ path: "services/api", include: false }], docsHome: "docs" }));
  const excluded = await runCli(fixture.workspace, env, ["workspace", "commit", "--plan", excludePlanFile]);
  assert.equal(excluded.code, 0, excluded.stderr);

  assert.match(excluded.stdout, /warnings:.*services\/api.*tracked in git.*git rm --cached/s);
});

test("S13 plain and JSON detect report proposals, provenance, notes and absence without prompting", async () => {
  const fixture = makeWorkspaceFixture();
  const env = workspaceEnv(fixture);
  const plain = await runCli(fixture.workspace, env, ["workspace", "detect"]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stdout, /recipe proposed: start, stop, health; ports 3000, 4100, 4200; width 3; RSS 1536 MiB/);
  assert.match(plain.stdout, /start, stop, health and ports from docker-compose\.yml/);
  assert.match(plain.stdout, /ports from \.maestro\/config\.yml/);
  assert.equal(plain.stdout.split("\n").filter((line) => line.includes("from docker-compose.yml")).length, 1);
  assert.doesNotMatch(plain.stdout, /^\s*(?:start|stop|health|ports) from docker-compose\.yml\s*$/m);
  assert.match(plain.stdout, /recipe proposed: start, stop; no ports; width 2; RSS 1024 MiB/);
  assert.match(plain.stdout, /start from Procfile/);
  assert.match(plain.stdout, /stop from package\.json/);
  assert.match(plain.stdout, /recipe proposed: start, stop, health; no ports; width 2; RSS 1024 MiB/);
  assert.match(plain.stdout, /start, stop and health from Makefile/);
  assert.match(plain.stdout, /note: Procfile also defines 'worker'; only Makefile's start target was used/);
  assert.match(plain.stdout, /recipe: none \(no supported source found\)/);
  for (const path of Object.keys(fixture.services).map((name) => `services/${name}`)) {
    const serviceLine = lineFor(plain.stdout, path);
    assert.ok(serviceLine.includes(path));
    assert.equal(plain.stdout.split("\n").filter((line) => line.includes(path) && /recipe proposed:|recipe: none|recipe: already confirmed|\bfrom (?:docker-compose|Makefile|Procfile|package\.json|\.maestro)/.test(line)).length, 0);
  }
  const json = await runCli(fixture.workspace, env, ["workspace", "detect", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  const services = JSON.parse(json.stdout).services as Array<{ path: string; proposedRecipe?: Record<string, unknown> }>;
  const byPath = new Map(services.map((service) => [service.path, service]));
  assert.deepEqual(byPath.get("services/api")?.proposedRecipe, {
    start: "docker compose -f docker-compose.yml up -d", stop: "docker compose -f docker-compose.yml down", health: "true",
    ports: [3000, 4100, 4200], width: 3, rssBytes: 1610612736,
    sources: [
      { kind: "compose", file: "docker-compose.yml", fields: ["start", "stop", "health", "ports"] },
      { kind: "package-json", file: "package.json", fields: [] },
      { kind: "config", file: ".maestro/config.yml", fields: ["ports"] },
    ], notes: [],
  });
  assert.deepEqual(byPath.get("services/web")?.proposedRecipe, {
    start: "npm start", stop: "npm run stop", ports: [], width: 2, rssBytes: 1073741824,
    sources: [
      { kind: "procfile", file: "Procfile", fields: ["start"] },
      { kind: "package-json", file: "package.json", fields: ["stop"] },
    ], notes: [],
  });
  assert.deepEqual(byPath.get("services/worker")?.proposedRecipe, {
    start: "make start", stop: "make stop", health: "make health", ports: [], width: 2, rssBytes: 1073741824,
    sources: [
      { kind: "makefile", file: "Makefile", fields: ["start", "stop", "health"] },
      { kind: "procfile", file: "Procfile", fields: [] },
    ], notes: ["Procfile also defines 'worker'; only Makefile's start target was used"],
  });
  assert.equal(byPath.get("services/shared")?.proposedRecipe, undefined);
});

test("S13 confirmed recipe status appears in plain output and JSON alongside fresh proposal", async () => {
  const fixture = makeWorkspaceFixture();
  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: [{ path: "services/api", recipe: { start: "keep-me", ports: [3000], width: 1, rss_bytes: 536870912 } }, "services/web"],
    docs_home: "docs/",
  }));
  const plain = await runCli(fixture.workspace, workspaceEnv(fixture), ["workspace", "detect"]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stdout, /recipe: already confirmed in workspace\.yml/);
  const json = await runCli(fixture.workspace, workspaceEnv(fixture), ["workspace", "detect", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  const api = (JSON.parse(json.stdout).services as Array<{ path: string; confirmedRecipe?: { start: string }; proposedRecipe?: { start: string } }>).find((service) => service.path === "services/api");
  assert.equal(api?.confirmedRecipe?.start, "keep-me");
  assert.equal(api?.proposedRecipe?.start, "docker compose -f docker-compose.yml up -d");
});
