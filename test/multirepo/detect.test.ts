import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";
import { detect, detectServices, inferEdges, order } from "../../src/multirepo/detect.ts";

// S1: detectServices lists every git repo directly under services/, by relative path, with
// `configured` correct, and counts a worktree's `.git` *file* equally to a plain `.git` dir.
test("S1 detectServices lists api/web/shared/worker, counts a worktree .git file, and detect() skips notes", () => {
  const fixture = makeWorkspaceFixture();
  const linkedDir = join(fixture.servicesDir, "linked-api");
  fixture.git(fixture.services.api, "worktree", "add", "-q", "-b", "detect-s1-linked", linkedDir, "HEAD");
  assert.equal(existsSync(join(linkedDir, ".git")), true);

  const services = detectServices(fixture.workspace);
  const byPath = new Map(services.map((s) => [s.path, s]));
  assert.equal(byPath.get("services/api")?.configured, true);
  assert.equal(byPath.get("services/web")?.configured, true);
  assert.equal(byPath.get("services/shared")?.configured, false);
  assert.equal(byPath.get("services/worker")?.configured, false);
  assert.equal(byPath.has("services/linked-api"), true, "a worktree's .git file must count as a git repo");
  assert.equal(byPath.get("services/linked-api")?.configured, false);
  assert.equal(byPath.has("services/notes"), false, "a non-git child must not appear in detectServices");

  const result = detect(fixture.workspace);
  assert.deepEqual(result.skipped, ["services/notes"]);
});

// S2: inferEdges produces the fixture's package and openapi edges, each with a reason naming
// the file and field, and the openapi edge's resolved path actually lands inside `api`'s dir.
test("S2 inferEdges reports package and openapi edges with file/field reasons", () => {
  const fixture = makeWorkspaceFixture();
  const services = detectServices(fixture.workspace).filter((s) =>
    ["services/api", "services/web", "services/shared", "services/worker"].includes(s.path));
  const edges = inferEdges(fixture.workspace, services);

  const webToShared = edges.find((e) => e.from === "services/web" && e.to === "services/shared" && e.kind === "package");
  assert.ok(webToShared, "web -> shared package edge");
  assert.match(webToShared!.reason, /package\.json/);
  assert.match(webToShared!.reason, /dependenc/i);
  // The reason must name the actual dependency key web's package.json lists, not a path the test built.
  assert.match(webToShared!.reason, /@acme\/shared/);

  const workerToShared = edges.find((e) => e.from === "services/worker" && e.to === "services/shared" && e.kind === "package");
  assert.ok(workerToShared, "worker -> shared package edge");
  assert.match(workerToShared!.reason, /package\.json/);
  assert.match(workerToShared!.reason, /@acme\/shared/);

  const webToApi = edges.find((e) => e.from === "services/web" && e.to === "services/api" && e.kind === "openapi");
  assert.ok(webToApi, "web -> api openapi edge");
  assert.match(webToApi!.reason, /package\.json/);
  assert.match(webToApi!.reason, /openapi/i);
  // The reason must name the actual field value web's package.json carries, not a path the test
  // resolved independently — web's openapi field is literally "../api/openapi.yaml".
  assert.match(webToApi!.reason, /\.\.\/api\/openapi\.yaml/);
  // Per Task 1: resolve that same field, read fresh from web's own package.json, relative to
  // web's own directory, and confirm it actually lands inside api's directory (the edge's `to`).
  const webPkg = JSON.parse(readFileSync(join(fixture.services.web, "package.json"), "utf8"));
  const resolvedOpenapiPath = join(fixture.services.web, webPkg.openapi);
  assert.equal(resolvedOpenapiPath.startsWith(`${fixture.services.api}/`) || resolvedOpenapiPath === fixture.services.api, true,
    "web's openapi field must resolve inside api's own directory");

  assert.equal(edges.length, 3, "only the three known edges should be inferred from the fixture");
});

// S3: order() runs Kahn's algorithm with an alphabetical tie-break; any valid topological order
// is acceptable (per architecture), but the ready-set tie-break must be alphabetical.
test("S3 order() returns a valid topological order with alphabetical tie-break", () => {
  const fixture = makeWorkspaceFixture();
  const services = detectServices(fixture.workspace).filter((s) =>
    ["services/api", "services/web", "services/shared", "services/worker"].includes(s.path));
  const edges = inferEdges(fixture.workspace, services);
  const { order: proposed, cycle } = order(services, edges);

  assert.deepEqual(cycle, []);
  assert.deepEqual([...proposed].sort(), services.map((s) => s.path).sort());

  const position = new Map(proposed.map((path, index) => [path, index]));
  for (const edge of edges) {
    assert.ok(position.get(edge.to)! < position.get(edge.from)!, `${edge.to} must precede ${edge.from}`);
  }

  // shared and api are both initially ready (in-degree zero); "api" < "services/shared" alphabetically
  // by full path ("services/api" < "services/shared"), so api must be placed first among the two.
  assert.equal(proposed[0], "services/api");
});

// S4: a planted two-service mutual dependency produces a non-empty cycle, both members appended
// alphabetically at the tail of order(), and order() must not throw.
test("S4 a mutual dependency cycle is flagged, not rejected", () => {
  const fixture = makeWorkspaceFixture();
  // Plant a cycle between shared and worker by also making shared depend on worker.
  const sharedPkg = join(fixture.services.shared, "package.json");
  const current = JSON.parse(readFileSync(sharedPkg, "utf8"));
  current.dependencies = { "@acme/worker": "0.0.0" };
  writeFileSync(sharedPkg, `${JSON.stringify(current, null, 2)}\n`);
  fixture.git(fixture.services.shared, "add", "-A");
  fixture.git(fixture.services.shared, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "cycle");

  const services = detectServices(fixture.workspace).filter((s) =>
    ["services/api", "services/web", "services/shared", "services/worker"].includes(s.path));
  const edges = inferEdges(fixture.workspace, services);
  const { order: proposed, cycle } = order(services, edges);

  assert.deepEqual(cycle, ["services/shared", "services/worker"]);
  assert.deepEqual(proposed.slice(-2), ["services/shared", "services/worker"]);
  assert.deepEqual([...proposed].sort(), services.map((s) => s.path).sort());
});

// S5: detect() composes detection + edges + order, proposes a default docs home, and never writes.
test("S5 detect() returns a full DetectResult and writes nothing", () => {
  const fixture = makeWorkspaceFixture();
  const workspaceYml = join(fixture.workspace, ".maestro", "workspace.yml");
  assert.equal(existsSync(workspaceYml), false);

  const result = detect(fixture.workspace);

  assert.deepEqual(result.skipped, ["services/notes"]);
  assert.equal(result.docsHome, join(fixture.workspace, "docs"));
  assert.equal(result.docsHome.startsWith("/"), true, "docsHome must be absolute");
  assert.deepEqual(result.cycle, []);
  assert.equal(result.controllerCap, 5);
  assert.equal(result.stackIdleTimeout, undefined);
  assert.equal(result.diff, undefined, "no prior workspace.yml means no diff");

  const paths = result.services.map((s) => s.path).sort();
  assert.deepEqual(paths, ["services/api", "services/shared", "services/web", "services/worker"]);
  assert.ok(result.edges.length >= 3);
  assert.ok(result.order.length === result.services.length);

  assert.equal(existsSync(workspaceYml), false, "detect() must not write to disk");
});

// S13: re-running detect() against a workspace with an existing workspace.yml reports the diff
// and carries over the prior confirmed order and top-level settings.
test("S13 re-detect reports diff.added/removed/unchanged and carries over prior settings", () => {
  const fixture = makeWorkspaceFixture();
  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  // "services/decommissioned" was confirmed before but no longer exists under services/ — it
  // must surface in diff.removed, alongside a genuinely added and a genuinely unchanged set.
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/decommissioned", "services/shared", "services/api", "services/web"],
    docs_home: "docs/",
    stack_idle_timeout: 900,
    controller_cap: 7,
  }));

  const result = detect(fixture.workspace);

  assert.ok(result.diff, "diff must be present when workspace.yml already existed");
  assert.deepEqual(result.diff!.added.sort(), ["services/worker"]);
  assert.deepEqual(result.diff!.removed.sort(), ["services/decommissioned"]);
  assert.deepEqual(result.diff!.unchanged.sort(), ["services/api", "services/shared", "services/web"]);

  // Top-level fields are carried onto DetectResult itself, not nested under diff.
  assert.equal(result.stackIdleTimeout, 900);
  assert.equal(result.controllerCap, 7);
  assert.equal(result.docsHome, join(fixture.workspace, "docs"));

  // The prior confirmed relative order for the unchanged services survives in `order`.
  const position = new Map(result.order.map((path, index) => [path, index]));
  assert.ok(position.get("services/shared")! < position.get("services/api")!);
  assert.ok(position.get("services/api")! < position.get("services/web")!);
});
