import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";
import { tempDir } from "../helpers/tmp.ts";
import { detect, detectServices, inferEdges, order } from "../../src/multirepo/detect.ts";

// S1: detectServices lists every git repo directly under services/, by relative path, with
// `configured` correct, and counts a worktree's `.git` *file* equally to a plain `.git` dir —
// including that a worktree of a configured service carries its committed .maestro/config.yml,
// so it reads as configured too.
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
  assert.equal(byPath.get("services/linked-api")?.configured, true, "the worktree checks out api's committed .maestro/config.yml too");
  assert.equal(byPath.has("services/notes"), false, "a non-git child must not appear in detectServices");

  const result = detect(fixture.workspace);
  assert.deepEqual(result.skipped, ["services/notes"]);
});

test("detect skips children with invalid .git markers", () => {
  const fixture = makeWorkspaceFixture();
  const empty = join(fixture.servicesDir, "empty-marker");
  const bogus = join(fixture.servicesDir, "bogus-marker");
  mkdirSync(join(empty, ".git"), { recursive: true });
  mkdirSync(bogus, { recursive: true });
  writeFileSync(join(bogus, ".git"), "not a gitdir marker\n");
  const detected = detect(fixture.workspace);
  assert.deepEqual(detected.skipped, ["services/bogus-marker", "services/empty-marker", "services/notes"]);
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

// S13 (reviewer fix round): re-detect must insert a newly-added service at the first index
// consistent with its edges to already-ordered services — mockup 08's exact case: prior
// order api, shared, web; a new `billing` service depends on `api` only, so it belongs
// right after api and before shared/web, not appended at the tail.
test("S13 re-detect inserts a newly-added service right after its already-placed provider", () => {
  const fixture = makeWorkspaceFixture();
  // Drop worker so the fixture's exact services are api/shared/web plus the new billing,
  // matching the mockup's own three-service-plus-one scenario precisely.
  rmSync(fixture.services.worker, { recursive: true, force: true });

  const billingDir = join(fixture.servicesDir, "billing");
  mkdirSync(billingDir, { recursive: true });
  fixture.git(billingDir, "init", "-q", "-b", "main");
  writeFileSync(join(billingDir, "package.json"), `${JSON.stringify({
    name: "@acme/billing",
    version: "0.0.0",
    dependencies: { "@acme/api": "0.0.0" },
  }, null, 2)}\n`);

  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/api", "services/shared", "services/web"],
    docs_home: "docs/",
  }));

  const result = detect(fixture.workspace);

  assert.deepEqual(result.diff!.added, ["services/billing"]);
  assert.deepEqual(result.diff!.removed, []);
  assert.deepEqual(result.diff!.unchanged.sort(), ["services/api", "services/shared", "services/web"]);
  assert.deepEqual(result.order, ["services/api", "services/billing", "services/shared", "services/web"]);
});

// Reviewer bounce (PR #516, round 2): inserting each new service at the same provider-only
// lower bound reverses their fresh Kahn order when two new services both depend on the same
// already-placed provider and have no edge between themselves — the merge must still place
// them in `addedSorted`'s (the fresh order's) relative sequence, not whatever provider-edge
// lower bound happens to land each one on independently.
test("re-detect keeps two new services depending on the same provider in fresh-order sequence", () => {
  const fixture = makeWorkspaceFixture();
  rmSync(fixture.services.web, { recursive: true, force: true });
  rmSync(fixture.services.worker, { recursive: true, force: true });

  const sharedPkg = join(fixture.services.shared, "package.json");
  const sharedCurrent = JSON.parse(readFileSync(sharedPkg, "utf8"));
  sharedCurrent.dependencies = { "@acme/api": "0.0.0" };
  writeFileSync(sharedPkg, `${JSON.stringify(sharedCurrent, null, 2)}\n`);
  fixture.git(fixture.services.shared, "add", "-A");
  fixture.git(fixture.services.shared, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "depend on api");

  const billingDir = join(fixture.servicesDir, "billing");
  mkdirSync(billingDir, { recursive: true });
  fixture.git(billingDir, "init", "-q", "-b", "main");
  writeFileSync(join(billingDir, "package.json"), `${JSON.stringify({
    name: "@acme/billing",
    version: "0.0.0",
    dependencies: { "@acme/api": "0.0.0" },
  }, null, 2)}\n`);

  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/api"],
    docs_home: "docs/",
  }));

  const result = detect(fixture.workspace);

  assert.deepEqual(result.diff!.added.sort(), ["services/billing", "services/shared"]);
  assert.deepEqual(result.diff!.unchanged, ["services/api"]);
  assert.deepEqual(result.order, ["services/api", "services/billing", "services/shared"]);
});

// Reviewer bounce (PR #516): a newly-added node whose edges to the unchanged services conflict
// (it is a provider for an early-placed node and a consumer of a late-placed one, so no index
// satisfies both bounds at once) must not silently violate the provider/consumer relationship a
// consumer needs — it must land before its earliest consumer rather than unconditionally after
// its last provider. Fixture: prior order web, api; web depends on shared (shared must precede
// web) but shared itself is made to depend on api (shared must follow api) — an unsatisfiable
// combination since api comes after web in the saved order. The merge must prefer keeping shared
// before web (its earliest consumer) over keeping it after api (its provider).
test("re-detect prefers placing a conflicting new node before its earliest consumer over after its provider", () => {
  const fixture = makeWorkspaceFixture();
  rmSync(fixture.services.worker, { recursive: true, force: true });

  // Drop web's openapi edge to api so the only edges in play are web->shared (default) and the
  // new shared->api this test adds.
  const webPkg = join(fixture.services.web, "package.json");
  const webCurrent = JSON.parse(readFileSync(webPkg, "utf8"));
  delete webCurrent.openapi;
  writeFileSync(webPkg, `${JSON.stringify(webCurrent, null, 2)}\n`);
  fixture.git(fixture.services.web, "add", "-A");
  fixture.git(fixture.services.web, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "drop openapi");

  const sharedPkg = join(fixture.services.shared, "package.json");
  const sharedCurrent = JSON.parse(readFileSync(sharedPkg, "utf8"));
  sharedCurrent.dependencies = { "@acme/api": "0.0.0" };
  writeFileSync(sharedPkg, `${JSON.stringify(sharedCurrent, null, 2)}\n`);
  fixture.git(fixture.services.shared, "add", "-A");
  fixture.git(fixture.services.shared, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "depend on api");

  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/web", "services/api"],
    docs_home: "docs/",
  }));

  const result = detect(fixture.workspace);

  assert.deepEqual(result.diff!.added, ["services/shared"]);
  assert.deepEqual(result.diff!.unchanged.sort(), ["services/api", "services/web"]);

  const position = new Map(result.order.map((path, index) => [path, index]));
  assert.ok(position.get("services/shared")! < position.get("services/web")!, "shared must precede web, its earliest consumer");
  assert.ok(position.get("services/web")! < position.get("services/api")!, "web and api must keep their prior relative order");
});

// Reviewer bounce (PR #516): a new provider that multiple unchanged services depend on must land
// before every one of them, not get stranded in the middle of the preserved prior order.
test("re-detect inserts a new shared provider before every unchanged consumer, not in between them", () => {
  const fixture = makeWorkspaceFixture();
  rmSync(fixture.services.worker, { recursive: true, force: true });

  const webPkg = join(fixture.services.web, "package.json");
  const webCurrent = JSON.parse(readFileSync(webPkg, "utf8"));
  delete webCurrent.openapi;
  writeFileSync(webPkg, `${JSON.stringify(webCurrent, null, 2)}\n`);
  fixture.git(fixture.services.web, "add", "-A");
  fixture.git(fixture.services.web, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "drop openapi");

  const apiPkg = join(fixture.services.api, "package.json");
  const apiCurrent = JSON.parse(readFileSync(apiPkg, "utf8"));
  apiCurrent.dependencies = { "@acme/shared": "0.0.0" };
  writeFileSync(apiPkg, `${JSON.stringify(apiCurrent, null, 2)}\n`);
  fixture.git(fixture.services.api, "add", "-A");
  fixture.git(fixture.services.api, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "depend on shared");

  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/web", "services/api"],
    docs_home: "docs/",
  }));

  const result = detect(fixture.workspace);

  assert.deepEqual(result.diff!.added, ["services/shared"]);
  assert.deepEqual(result.diff!.unchanged.sort(), ["services/api", "services/web"]);

  const position = new Map(result.order.map((path, index) => [path, index]));
  assert.ok(position.get("services/shared")! < position.get("services/web")!, "shared must precede web, which depends on it");
  assert.ok(position.get("services/shared")! < position.get("services/api")!, "shared must precede api, which depends on it");
  assert.ok(position.get("services/web")! < position.get("services/api")!, "web and api must keep their prior relative order");
});

// Reviewer bounce (PR #516): a new node that consumes an existing, already-placed provider must
// land after it even when that provider sits late in the preserved prior order.
test("re-detect inserts a new consumer after an existing late provider", () => {
  const fixture = makeWorkspaceFixture();
  rmSync(fixture.services.worker, { recursive: true, force: true });

  const webPkg = join(fixture.services.web, "package.json");
  const webCurrent = JSON.parse(readFileSync(webPkg, "utf8"));
  delete webCurrent.openapi;
  delete webCurrent.dependencies;
  writeFileSync(webPkg, `${JSON.stringify(webCurrent, null, 2)}\n`);
  fixture.git(fixture.services.web, "add", "-A");
  fixture.git(fixture.services.web, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "drop deps");

  const notifierDir = join(fixture.servicesDir, "notifier");
  mkdirSync(notifierDir, { recursive: true });
  fixture.git(notifierDir, "init", "-q", "-b", "main");
  writeFileSync(join(notifierDir, "package.json"), `${JSON.stringify({
    name: "@acme/notifier",
    version: "0.0.0",
    dependencies: { "@acme/shared": "0.0.0" },
  }, null, 2)}\n`);

  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/api", "services/web", "services/shared"],
    docs_home: "docs/",
  }));

  const result = detect(fixture.workspace);

  assert.deepEqual(result.diff!.added, ["services/notifier"]);
  assert.deepEqual(result.diff!.unchanged.sort(), ["services/api", "services/shared", "services/web"]);

  const position = new Map(result.order.map((path, index) => [path, index]));
  assert.ok(position.get("services/shared")! < position.get("services/notifier")!, "notifier must land after shared, its provider");
  assert.equal(position.get("services/api"), 0);
  assert.equal(position.get("services/web"), 1);
  assert.equal(position.get("services/shared"), 2);
});

// PR #516 (bounce 4): re-detect's merge must be a constrained topological sort, valid by
// construction, not a greedy insertion. A new provider/consumer pair must land wherever it
// satisfies both its own edges and the prior relative order of every unchanged service — and
// the result must be deterministic across repeated calls.
test("re-detect places a new provider/consumer pair consistent with fresh edges and the prior order, deterministically", () => {
  const fixture = makeWorkspaceFixture();
  rmSync(fixture.services.worker, { recursive: true, force: true });

  const webPkg = join(fixture.services.web, "package.json");
  const webCurrent = JSON.parse(readFileSync(webPkg, "utf8"));
  delete webCurrent.openapi;
  writeFileSync(webPkg, `${JSON.stringify(webCurrent, null, 2)}\n`);
  fixture.git(fixture.services.web, "add", "-A");
  fixture.git(fixture.services.web, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "drop openapi");

  // `shared` becomes new relative to the prior order [api, web]: it already provides web (web
  // depends on shared by default in the fixture) and now also consumes api.
  const sharedDir = fixture.services.shared;
  const sharedPkg = join(sharedDir, "package.json");
  writeFileSync(sharedPkg, `${JSON.stringify({ name: "@acme/shared", version: "0.0.0", dependencies: { "@acme/api": "0.0.0" } }, null, 2)}\n`);
  fixture.git(sharedDir, "add", "-A");
  fixture.git(sharedDir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "shared depends on api");

  const workerDir = join(fixture.servicesDir, "worker2");
  mkdirSync(workerDir, { recursive: true });
  fixture.git(workerDir, "init", "-q", "-b", "main");
  writeFileSync(join(workerDir, "package.json"), `${JSON.stringify({
    name: "@acme/worker2",
    version: "0.0.0",
    dependencies: { "@acme/shared": "0.0.0" },
  }, null, 2)}\n`);

  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/api", "services/web"],
    docs_home: "docs/",
  }));

  const first = detect(fixture.workspace);
  const second = detect(fixture.workspace);
  assert.deepEqual(first.order, second.order, "the merge must be deterministic");

  assert.deepEqual(first.diff!.added.sort(), ["services/shared", "services/worker2"]);
  assert.deepEqual(first.diff!.unchanged.sort(), ["services/api", "services/web"]);
  assert.deepEqual(first.orderConflicts, [], "every edge here is satisfiable; no conflict expected");

  const position = new Map(first.order.map((path, index) => [path, index]));
  assert.ok(position.get("services/api")! < position.get("services/shared")!, "shared depends on api");
  assert.ok(position.get("services/shared")! < position.get("services/web")!, "web depends on shared");
  assert.ok(position.get("services/shared")! < position.get("services/worker2")!, "worker2 depends on shared");
  assert.ok(position.get("services/api")! < position.get("services/web")!, "api and web keep their prior relative order");
});

// PR #516 (bounce 4): when a prior confirmed order contradicts a freshly inferred edge, the
// chain of unchanged services' prior relative order wins; the conflicting fresh edge is dropped
// and reported in `orderConflicts` rather than silently violated or thrown.
test("re-detect reports an order conflict and keeps the prior order when a fresh edge contradicts it", () => {
  const fixture = makeWorkspaceFixture();
  rmSync(fixture.services.worker, { recursive: true, force: true });

  const webPkg = join(fixture.services.web, "package.json");
  const webCurrent = JSON.parse(readFileSync(webPkg, "utf8"));
  delete webCurrent.openapi;
  writeFileSync(webPkg, `${JSON.stringify(webCurrent, null, 2)}\n`);
  fixture.git(fixture.services.web, "add", "-A");
  fixture.git(fixture.services.web, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "drop openapi");

  // web now depends on api directly — a fresh edge that contradicts the prior order [web, api].
  webCurrent.dependencies = { "@acme/api": "0.0.0" };
  writeFileSync(webPkg, `${JSON.stringify(webCurrent, null, 2)}\n`);
  fixture.git(fixture.services.web, "add", "-A");
  fixture.git(fixture.services.web, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "web depends on api");

  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/web", "services/api"],
    docs_home: "docs/",
  }));

  const result = detect(fixture.workspace);

  assert.deepEqual(result.diff!.added.sort(), ["services/shared"]);
  assert.deepEqual(result.diff!.unchanged.sort(), ["services/api", "services/web"]);
  assert.deepEqual(result.order.filter((p) => p !== "services/shared"), ["services/web", "services/api"],
    "the prior relative order of web, api must survive the conflict");

  assert.equal(result.orderConflicts.length, 1);
  assert.equal(result.orderConflicts[0]!.from, "services/web");
  assert.equal(result.orderConflicts[0]!.to, "services/api");
  assert.match(result.orderConflicts[0]!.reason, /\S/);
});

// Merge-queue bounce #6: the chain edges driving the re-detect merge must come from the prior
// order exactly as written in workspace.yml, never from diff.unchanged's alphabetically sorted
// list. With no edges among them at all, three unrelated unchanged services confirmed in a
// non-alphabetical order (web, api, shared) must keep that exact order, not get silently
// reordered to the alphabetical api, shared, web.
test("re-detect keeps the exact prior order for unrelated unchanged services with no edges among them", () => {
  const fixture = makeWorkspaceFixture();
  rmSync(fixture.services.worker, { recursive: true, force: true });

  const webPkg = join(fixture.services.web, "package.json");
  const webCurrent = JSON.parse(readFileSync(webPkg, "utf8"));
  delete webCurrent.openapi;
  delete webCurrent.dependencies;
  writeFileSync(webPkg, `${JSON.stringify(webCurrent, null, 2)}\n`);
  fixture.git(fixture.services.web, "add", "-A");
  fixture.git(fixture.services.web, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "drop all deps");

  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/web", "services/api", "services/shared"],
    docs_home: "docs/",
  }));

  const result = detect(fixture.workspace);

  assert.equal(result.edges.length, 0, "this fixture variant must have no edges among api/shared/web");
  assert.deepEqual(result.diff!.added, []);
  assert.deepEqual(result.diff!.removed, []);
  assert.deepEqual(result.diff!.unchanged.sort(), ["services/api", "services/shared", "services/web"]);
  assert.deepEqual(result.order, ["services/web", "services/api", "services/shared"]);
});

// Reviewer bounce: a hand-edited workspace.yml can carry a duplicate services[] path even
// though commit() now rejects writing one. detect() must de-duplicate (keep the first
// occurrence) so the duplicate never builds a self-edge in the prior-order chain and the
// service appears exactly once in the proposed order.
test("detect() de-duplicates a hand-edited workspace.yml's services, keeping the service once in order", () => {
  const fixture = makeWorkspaceFixture();
  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/api", "services/shared", "services/api", "services/web"],
    docs_home: "docs/",
  }));

  const result = detect(fixture.workspace);

  assert.deepEqual(result.diff!.unchanged.sort(), ["services/api", "services/shared", "services/web"]);
  assert.deepEqual(result.diff!.added, ["services/worker"]);
  assert.equal(result.order.filter((p) => p === "services/api").length, 1, "api must appear exactly once in order");
  assert.deepEqual([...result.order].sort(), ["services/api", "services/shared", "services/web", "services/worker"]);
});

// Issue 2: a structurally invalid workspace.yml must not make detect() throw; a malformed
// `services` field (not an array of strings) is treated as no prior state at all.
test("detect() treats a workspace.yml with a malformed `services` field as absent", () => {
  const fixture = makeWorkspaceFixture();
  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: "services/api", // not an array at all
    docs_home: "docs/",
    controller_cap: 7,
  }));

  const result = detect(fixture.workspace);

  assert.equal(result.diff, undefined, "a malformed services field means there is nothing to diff against");
  assert.equal(result.controllerCap, 5, "falls back to the schema default, not the malformed document's value");
  assert.equal(result.stackIdleTimeout, undefined);
  assert.equal(result.docsHome, join(fixture.workspace, "docs"));
});

test("detect() treats a workspace.yml whose services array has a non-string entry as absent", () => {
  const fixture = makeWorkspaceFixture();
  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/api", 5],
    docs_home: "docs/",
  }));

  const result = detect(fixture.workspace);

  assert.equal(result.diff, undefined, "a non-string entry invalidates the whole services field");
});

// Issue 2: a structurally valid `services` array must still drive the diff even when the other
// fields are the wrong type — those individual fields are ignored, not fatal to the document.
test("detect() ignores wrong-typed docs_home/stack_idle_timeout/controller_cap without losing the services diff", () => {
  const fixture = makeWorkspaceFixture();
  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/api", "services/web"],
    docs_home: 42,
    stack_idle_timeout: "soon",
    controller_cap: "many",
  }));

  const result = detect(fixture.workspace);

  assert.ok(result.diff, "a structurally valid services array still produces a diff");
  assert.deepEqual(result.diff!.unchanged.sort(), ["services/api", "services/web"]);
  assert.deepEqual(result.diff!.added.sort(), ["services/shared", "services/worker"]);
  assert.equal(result.docsHome, join(fixture.workspace, "docs"), "non-string docs_home is ignored, default used");
  assert.equal(result.stackIdleTimeout, undefined, "non-number stack_idle_timeout is ignored");
  assert.equal(result.controllerCap, 5, "non-number controller_cap is ignored, schema default used");
});

// Issue 3: an openapi/proto spec path must resolve by real path containment (not just a string
// prefix check): a nested path still lands inside its provider, a path outside every detected
// service yields no edge, and a service naming both `openapi` and `proto` gets both edges.
test("inferEdges resolves openapi/proto specs by path containment: nested, outside, and both fields", () => {
  const fixture = makeWorkspaceFixture();

  // Nested: api's own spec now lives one level deeper, under api/spec/; gateway's openapi
  // field must still resolve inside api's directory.
  mkdirSync(join(fixture.services.api, "spec"), { recursive: true });
  writeFileSync(join(fixture.services.api, "spec", "openapi.yaml"), "openapi: 3.0.0\n");

  const gatewayDir = join(fixture.servicesDir, "gateway");
  mkdirSync(gatewayDir, { recursive: true });
  fixture.git(gatewayDir, "init", "-q", "-b", "main");
  writeFileSync(join(gatewayDir, "package.json"), `${JSON.stringify({
    name: "@acme/gateway",
    version: "0.0.0",
    openapi: "../api/spec/openapi.yaml",
  }, null, 2)}\n`);

  // Outside: orphan's openapi field resolves outside every detected service's directory.
  const orphanDir = join(fixture.servicesDir, "orphan");
  mkdirSync(orphanDir, { recursive: true });
  fixture.git(orphanDir, "init", "-q", "-b", "main");
  writeFileSync(join(orphanDir, "package.json"), `${JSON.stringify({
    name: "@acme/orphan",
    version: "0.0.0",
    openapi: "../../outside.yaml",
  }, null, 2)}\n`);

  // Both fields: multi depends on api via openapi and on shared via proto, in the same package.json.
  const multiDir = join(fixture.servicesDir, "multi");
  mkdirSync(multiDir, { recursive: true });
  fixture.git(multiDir, "init", "-q", "-b", "main");
  writeFileSync(join(multiDir, "package.json"), `${JSON.stringify({
    name: "@acme/multi",
    version: "0.0.0",
    openapi: "../api/openapi.yaml",
    proto: "../shared/shared.proto",
  }, null, 2)}\n`);

  const services = detectServices(fixture.workspace);
  const edges = inferEdges(fixture.workspace, services);

  const gatewayToApi = edges.find((e) => e.from === "services/gateway" && e.kind === "openapi");
  assert.ok(gatewayToApi, "a nested spec path still resolves inside the provider's directory");
  assert.equal(gatewayToApi!.to, "services/api");
  assert.match(gatewayToApi!.reason, /\.\.\/api\/spec\/openapi\.yaml/);

  const orphanEdges = edges.filter((e) => e.from === "services/orphan");
  assert.deepEqual(orphanEdges, [], "a spec path outside every detected service yields no edge");

  const multiEdges = edges.filter((e) => e.from === "services/multi");
  assert.equal(multiEdges.length, 2, "both openapi and proto fields each yield their own edge when present together");
  // DependencyEdge.kind only distinguishes "package" | "openapi" (src/multirepo/types.ts) — the
  // proto convention reuses the "openapi" kind, distinguished instead by each edge's `reason`.
  assert.ok(multiEdges.some((e) => e.kind === "openapi" && e.to === "services/api" && /"openapi"/.test(e.reason)));
  assert.ok(multiEdges.some((e) => e.kind === "openapi" && e.to === "services/shared" && /"proto"/.test(e.reason)));
});

// Reviewer bounce: a symlinked services/ directory must not be followed — detectServices (and
// therefore detect()) must refuse with a clear error, matching clone()/commit()'s wording, rather
// than listing whatever repos happen to live at the symlink's target.
test("detectServices and detect() refuse a symlinked services/ directory", () => {
  const fixture = makeWorkspaceFixture();
  const external = tempDir("maestro-external-services-");
  rmSync(fixture.servicesDir, { recursive: true, force: true });
  symlinkSync(external, fixture.servicesDir, "dir");

  assert.throws(() => detectServices(fixture.workspace), /symbolic link/i);
  assert.throws(() => detect(fixture.workspace), /symbolic link/i);
});

// Reviewer bounce: detect() must resolve a relative workspaceRoot to absolute before deriving
// docsHome (and everything else), so calling it with "." (as the MCP server's cwd fallback can)
// still produces an absolute docsHome, not a relative one built off the raw argument.
test("detect() resolves a relative workspaceRoot to an absolute docsHome", () => {
  const fixture = makeWorkspaceFixture();
  const relativeWorkspace = relative(process.cwd(), fixture.workspace);

  const result = detect(relativeWorkspace);

  assert.equal(result.docsHome, join(fixture.workspace, "docs"));
  assert.equal(result.docsHome.startsWith("/"), true, "docsHome must be absolute even from a relative workspaceRoot");
});

test("S9 re-detect carries confirmed recipe unchanged while proposing changed source ports", () => {
  const fixture = makeWorkspaceFixture();
  const path = join(fixture.workspace, ".maestro", "workspace.yml");
  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  const confirmed = { start: "keep-me", ports: [3000], width: 1, rss_bytes: 536870912 };
  writeFileSync(path, stringify({ services: [{ path: "services/api", recipe: confirmed }, "services/web", "services/shared", "services/worker"], docs_home: "docs/" }));
  const before = readFileSync(path, "utf8");
  const compose = join(fixture.services.api, "docker-compose.yml");
  writeFileSync(compose, readFileSync(compose, "utf8").replace('      - "3000:3000"', '      - "3000:3000"\n      - "4300:4300"'));
  const result = detect(fixture.workspace);
  const api = result.services.find((service) => service.path === "services/api");
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(api?.confirmedRecipe, confirmed);
  assert.equal(api?.proposedRecipe?.start, "docker compose -f docker-compose.yml up -d");
  assert.deepEqual(api?.proposedRecipe?.ports, [3000, 4100, 4200, 4300]);
  assert.notEqual(api?.proposedRecipe?.start, api?.confirmedRecipe?.start);
});

test("S9 invalid nested recipe leaves its path and other entries in re-detect", () => {
  const fixture = makeWorkspaceFixture();
  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), stringify({
    services: ["services/web", { path: "services/api", recipe: { start: "bad-width", ports: [3000], width: 0, rss_bytes: 536870912 } }],
    docs_home: "docs/",
  }));
  const result = detect(fixture.workspace);
  assert.ok(result.diff?.unchanged.includes("services/web"));
  assert.ok(result.diff?.unchanged.includes("services/api"));
  assert.equal(result.services.find((service) => service.path === "services/api")?.confirmedRecipe, undefined);
});
