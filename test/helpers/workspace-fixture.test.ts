import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { makeWorkspaceFixture } from "./workspace-fixture.ts";
import { tempDir } from "./tmp.ts";

test("workspace repo ignores services/", () => {
  const fx = makeWorkspaceFixture();
  const status = fx.git(fx.workspace, "status", "--porcelain");
  assert.equal(status, "");
  const ignored = fx.git(fx.workspace, "check-ignore", "services");
  assert.equal(ignored, "services");
});

test("each service is its own clean git repo on main", () => {
  const fx = makeWorkspaceFixture();
  for (const dir of Object.values(fx.services)) {
    assert.equal(fx.git(dir, "status", "--porcelain"), "");
    assert.equal(fx.git(dir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  }
});

test("configured services have .maestro/config.yml, unconfigured don't", () => {
  const fx = makeWorkspaceFixture();
  for (const name of fx.configured) {
    const dir = fx.services[name as keyof typeof fx.services];
    assert.ok(existsSync(join(dir, ".maestro", "config.yml")), `${name} should be configured`);
  }
  for (const name of fx.unconfigured) {
    const dir = fx.services[name as keyof typeof fx.services];
    assert.equal(existsSync(join(dir, ".maestro", "config.yml")), false, `${name} should not be configured`);
  }
});

test("notes is a plain directory, not a git repo", () => {
  const fx = makeWorkspaceFixture();
  assert.ok(existsSync(join(fx.nonGitDir, "README.md")));
  assert.equal(existsSync(join(fx.nonGitDir, ".git")), false);
  // notes/ sits inside the workspace repo's working tree, so git resolves it to the enclosing
  // workspace repo rather than refusing outright; detection must check for notes/.git itself.
  assert.equal(fx.git(fx.nonGitDir, "rev-parse", "--show-toplevel"), fx.workspace);
});

test("the bare remote clones by filesystem path and contains the billing package", () => {
  const fx = makeWorkspaceFixture();
  const dest = join(tempDir("maestro-workspace-fixture-clone-"), "billing");
  fx.git(fx.root, "clone", "-q", fx.cloneUrl, dest);
  const pkg = JSON.parse(readFileSync(join(dest, "package.json"), "utf8")) as { name: string };
  assert.equal(pkg.name, `@acme/${fx.cloneName}`);
});

test("api has both port branches and web has the collision branch", () => {
  const fx = makeWorkspaceFixture();
  for (const branch of fx.portBranches.branches) {
    fx.git(fx.services[fx.portBranches.service], "rev-parse", "--verify", branch);
  }
  fx.git(fx.services[fx.collision.service], "rev-parse", "--verify", fx.collision.branch);
});

test("every planted edge file exists and names the referenced dependency", () => {
  const fx = makeWorkspaceFixture();
  for (const edge of fx.edges) {
    assert.ok(existsSync(edge.file), `${edge.file} should exist`);
    const content = readFileSync(edge.file, "utf8");
    assert.ok(content.includes(edge.to), `${edge.file} should reference ${edge.to}`);
  }
});

test("every planted recipe file exists and contains its documented values", () => {
  const fx = makeWorkspaceFixture();
  const compose = fx.recipes.api.dockerCompose!;
  const composeContent = readFileSync(compose.file, "utf8");
  assert.ok(composeContent.includes(compose.service));
  for (const port of compose.ports) assert.ok(composeContent.includes(port));
  const parsedCompose = parse(composeContent) as { services: Record<string, { image: string; healthcheck: { test: string[] } }> };
  assert.deepEqual(Object.keys(parsedCompose.services), compose.services.map((service) => service.name));
  for (const service of compose.services) {
    assert.equal(parsedCompose.services[service.name].image, service.image);
    assert.deepEqual(parsedCompose.services[service.name].healthcheck.test.slice(1), [service.health]);
  }
  const decoy = fx.recipes.api.composeDecoy!;
  const parsedDecoy = parse(readFileSync(decoy.file, "utf8")) as { services: Record<string, { ports: string[]; healthcheck: { test: string[] } }> };
  assert.deepEqual(Object.keys(parsedDecoy.services), [decoy.service]);
  assert.deepEqual(parsedDecoy.services[decoy.service].ports, [decoy.port]);
  assert.deepEqual(parsedDecoy.services[decoy.service].healthcheck.test, ["CMD", decoy.health]);
  const config = fx.recipes.api.configPorts!;
  assert.deepEqual((parse(readFileSync(config.file, "utf8")) as { services: Record<string, number> }).services, config.services);

  for (const [serviceName, recipe] of Object.entries(fx.recipes)) {
    if (recipe.procfile) {
      const content = readFileSync(recipe.procfile.file, "utf8");
      for (const [proc, command] of Object.entries(recipe.procfile.processes)) {
        assert.ok(content.includes(`${proc}: ${command}`), `${serviceName} Procfile should have ${proc}`);
      }
    }
    if (recipe.packageJson) {
      const pkg = JSON.parse(readFileSync(recipe.packageJson.file, "utf8")) as { scripts: Record<string, string> };
      for (const [script, command] of Object.entries(recipe.packageJson.scripts)) {
        assert.equal(pkg.scripts[script], command, `${serviceName} package.json script ${script}`);
      }
    }
    if (recipe.makefile) {
      const content = readFileSync(recipe.makefile.file, "utf8");
      assert.equal(content, recipe.makefile.targets.map((target) => `${target}:\n\t@true\n`).join(""));
    }
  }
  const sharedPkg = JSON.parse(readFileSync(join(fx.services.shared, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(sharedPkg).sort(), ["name", "version"]);
});

test("two fixtures don't share paths", () => {
  const a = makeWorkspaceFixture();
  const b = makeWorkspaceFixture();
  assert.notEqual(a.root, b.root);
  assert.notEqual(a.cloneUrl, b.cloneUrl);
});

test("order lists every service once, providers before their consumers", () => {
  const fx = makeWorkspaceFixture();
  assert.deepEqual([...fx.order].sort(), Object.keys(fx.services).sort());
  for (const edge of fx.edges) {
    assert.ok(fx.order.indexOf(edge.to) < fx.order.indexOf(edge.from), `${edge.to} must precede ${edge.from}`);
  }
});
