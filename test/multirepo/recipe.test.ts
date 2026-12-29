import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "../helpers/tmp.ts";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";
import { detectStackRecipe, mergeRecipeSources, parseCompose, parseConfigPorts, parseMakefile, parsePackageJsonScripts, parsePortsInput, parsePositiveIntInput, parseProcfile, type RecipeSource } from "../../src/multirepo/recipe.ts";

const apiProposal = {
  start: "docker compose -f docker-compose.yml up -d",
  stop: "docker compose -f docker-compose.yml down",
  health: "true",
  ports: [3000, 4100, 4200], width: 3, rssBytes: 1610612736,
  sources: [
    { kind: "compose", file: "docker-compose.yml", fields: ["start", "stop", "health", "ports"] },
    { kind: "package-json", file: "package.json", fields: [] },
    { kind: "config", file: ".maestro/config.yml", fields: ["ports"] },
  ], notes: [],
};

test("S1 each recipe parser reads its fixture source and missing sources contribute nothing", () => {
  const fx = makeWorkspaceFixture();
  assert.deepEqual(parseCompose(fx.services.api), { kind: "compose", file: "docker-compose.yml", start: apiProposal.start, stop: apiProposal.stop, health: "true", ports: [3000, 4100], width: 2 });
  assert.deepEqual(parseConfigPorts(fx.services.api), { kind: "config", file: ".maestro/config.yml", ports: [4200], width: 0 });
  assert.deepEqual(parsePackageJsonScripts(fx.services.api), { kind: "package-json", file: "package.json", start: "npm start", stop: "npm run stop", width: 1 });
  assert.deepEqual(parseProcfile(fx.services.web), { source: { kind: "procfile", file: "Procfile", start: "npm start", width: 1, procfileNames: { chosen: "web", extras: [] } }, notes: [] });
  assert.deepEqual(parseMakefile(fx.services.worker), { kind: "makefile", file: "Makefile", start: "make start", stop: "make stop", health: "make health", width: 1 });
  const empty = tempDir("recipe-empty-");
  for (const dir of [empty, fx.services.shared]) {
    assert.equal(parseCompose(dir), undefined);
    assert.equal(parseMakefile(dir), undefined);
    assert.equal(parseProcfile(dir), undefined);
    assert.equal(parsePackageJsonScripts(dir), undefined);
    assert.equal(parseConfigPorts(dir), undefined);
  }
});

test("S1 aliases and compose host port forms parse exactly", () => {
  const dir = tempDir("recipe-alias-");
  writeFileSync(join(dir, "Makefile"), "healthcheck:\n\t@true\n");
  assert.equal(parseMakefile(dir)?.health, "make healthcheck");
  writeFileSync(join(dir, "Makefile"), "health:\n\t@true\nhealthcheck:\n\t@true\n");
  assert.equal(parseMakefile(dir)?.health, "make health");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { healthcheck: "true" } }));
  assert.equal(parsePackageJsonScripts(dir)?.health, "npm run healthcheck");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { health: "true", healthcheck: "false" } }));
  assert.equal(parsePackageJsonScripts(dir)?.health, "npm run health");
  writeFileSync(join(dir, "docker-compose.yml"), 'services:\n  app:\n    ports: ["8080:80", "127.0.0.1:3000:3000", "80", "80/tcp"]\n');
  assert.deepEqual(parseCompose(dir)?.ports, [3000, 8080]);
});

test("S1 ignores Procfile comments and blank compose health checks while parsing published ports", () => {
  const dir = tempDir("recipe-realistic-inputs-");
  writeFileSync(join(dir, "Procfile"), "# web: old command\nweb: npm start\n");
  assert.equal(parseProcfile(dir)?.source.start, "npm start");
  writeFileSync(join(dir, "compose.yml"), `services:\n  first:\n    healthcheck:\n      test: ["CMD"]\n    ports:\n      - target: 80\n      - target: 80\n        published: "8080"\n      - 3000\n      - "80"\n  second:\n    healthcheck:\n      test: ["CMD-SHELL", "   "]\n  third:\n    healthcheck:\n      test: ["CMD", "healthy"]\n`);
  assert.deepEqual(parseCompose(dir)?.ports, [8080]);
  assert.equal(parseCompose(dir)?.health, "healthy");
  writeFileSync(join(dir, "compose.yml"), `services:\n  first:\n    healthcheck:\n      test: ["CMD-SHELL"]\n  second:\n    healthcheck:\n      test: ["CMD", "later"]\n`);
  assert.equal(parseCompose(dir)?.health, "later");
});

test("S1 Makefile parses multiple double-colon targets but ignores assignments", () => {
  const dir = tempDir("recipe-make-targets-");
  for (const rule of ["start:", "start:deps", "start: deps", "start::deps", "start stop: deps"]) {
    writeFileSync(join(dir, "Makefile"), rule);
    assert.equal(parseMakefile(dir)?.start, "make start", `${rule} should be a target rule`);
  }
  writeFileSync(join(dir, "Makefile"), "start:=x\nstart::=x\nstart ::= x\n");
  assert.equal(parseMakefile(dir), undefined);
  writeFileSync(join(dir, "Makefile"), "start := value\nstop ::= value\nstart stop:: deps\nhealth: deps\n");
  assert.deepEqual(parseMakefile(dir), { kind: "makefile", file: "Makefile", start: "make start", stop: "make stop", health: "make health", width: 1 });
});

test("S2 merge uses field precedence independently and unions sorted ports", () => {
  const sources: RecipeSource[] = [
    { kind: "compose", file: "docker-compose.yml", start: "compose-start", ports: [8080], width: 2 },
    { kind: "makefile", file: "Makefile", start: "make-start", stop: "make-stop", ports: [4100], width: 1 },
    { kind: "procfile", file: "Procfile", start: "proc-start", stop: "proc-stop", health: "proc-health", ports: [8080, 3000], width: 1, procfileNames: { chosen: "web", extras: [] } },
    { kind: "package-json", file: "package.json", start: "npm-start", stop: "npm-stop", health: "npm-health", ports: [4200], width: 1 },
    { kind: "config", file: ".maestro/config.yml", ports: [4200, 2000], width: 0 },
  ];
  const result = mergeRecipeSources(sources);
  assert.equal(result?.start, "compose-start");
  assert.equal(result?.stop, "make-stop");
  assert.equal(result?.health, "proc-health");
  assert.deepEqual(result?.ports, [2000, 3000, 4100, 4200, 8080]);
  assert.equal(result?.width, 5);
  assert.deepEqual(result?.sources.map((s) => s.fields), [["start", "ports"], ["stop", "ports"], ["health", "ports"], ["ports"], ["ports"]]);
  const dir = tempDir("recipe-package-health-");
  writeFileSync(join(dir, "Procfile"), "web: npm start\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { health: "true" } }));
  assert.equal(detectStackRecipe(dir)?.health, "npm run health");
});

test("S2 multi-process Procfile notes name every unused candidate for each winning source", () => {
  const dir = tempDir("recipe-processes-");
  writeFileSync(join(dir, "Procfile"), "web: npm start\nclock: node clock.js\nmail: node mail.js\n");
  const parsed = parseProcfile(dir)!;
  const procNotes = ["clock", "mail"].map((name) => `Procfile also defines '${name}'; only 'web' was used as start`);
  assert.deepEqual(parsed.source.procfileNames, { chosen: "web", extras: ["clock", "mail"] });
  assert.deepEqual(parsed.notes, procNotes);
  assert.deepEqual(detectStackRecipe(dir)?.notes, procNotes);
  for (const winner of [
    { source: { kind: "makefile", file: "Makefile", start: "make start", width: 1 } as RecipeSource, wording: "Makefile's start target" },
    { source: { kind: "compose", file: "docker-compose.yml", start: "compose", width: 1 } as RecipeSource, wording: "the compose start command" },
  ]) {
    const result = mergeRecipeSources([winner.source, parsed.source], procNotes);
    assert.deepEqual(result?.notes, ["web", "clock", "mail"].map((name) => `Procfile also defines '${name}'; only ${winner.wording} was used`));
    assert.deepEqual(result?.sources[1].fields, []);
  }
});

test("S3 docker-compose.yml wins filename tie and first supported healthcheck wins", () => {
  const fx = makeWorkspaceFixture();
  assert.deepEqual(detectStackRecipe(fx.services.api), apiProposal);
  const dir = tempDir("recipe-second-health-");
  writeFileSync(join(dir, "compose.yml"), 'services:\n  first:\n    image: busybox\n  second:\n    healthcheck:\n      test: ["CMD-SHELL", "second"]\n');
  assert.equal(parseCompose(dir)?.health, "second");
  assert.equal(parseCompose(dir)?.width, 2);
});

test("S4 width counts losing sources and config-only proposal has minimum width", () => {
  const fx = makeWorkspaceFixture();
  assert.equal(detectStackRecipe(fx.services.api)?.width, 3);
  assert.equal(detectStackRecipe(fx.services.api)?.rssBytes, 1610612736);
  const worker = detectStackRecipe(fx.services.worker);
  assert.equal(worker?.width, 2);
  assert.equal(worker?.rssBytes, 1073741824);
  assert.deepEqual(worker?.sources, [
    { kind: "makefile", file: "Makefile", fields: ["start", "stop", "health"] },
    { kind: "procfile", file: "Procfile", fields: [] },
  ]);
  assert.deepEqual(worker?.notes, ["Procfile also defines 'worker'; only Makefile's start target was used"]);
  const dir = tempDir("recipe-ports-only-");
  mkdirSync(join(dir, ".maestro"));
  writeFileSync(join(dir, ".maestro/config.yml"), "services: { only: 4200 }\n");
  assert.equal(detectStackRecipe(dir)?.width, 1);
  assert.equal(detectStackRecipe(dir)?.rssBytes, 536870912);
});

test("S5 absent sources have no proposal while config ports alone yield incomplete proposal", () => {
  const fx = makeWorkspaceFixture();
  assert.equal(detectStackRecipe(fx.services.shared), undefined);
  assert.equal(detectStackRecipe(tempDir("recipe-none-")), undefined);
  const dir = tempDir("recipe-only-config-");
  mkdirSync(join(dir, ".maestro"));
  writeFileSync(join(dir, ".maestro/config.yml"), "services: { only: 4200 }\n");
  assert.deepEqual(detectStackRecipe(dir), { ports: [4200], width: 1, rssBytes: 536870912, sources: [{ kind: "config", file: ".maestro/config.yml", fields: ["ports"] }], notes: [] });
});

test("S6 edited ports, width and RSS validate with field-specific errors and preserve prior edits", () => {
  assert.deepEqual(parsePortsInput(""), { ok: true, ports: [] });
  assert.deepEqual(parsePortsInput("  \t "), { ok: true, ports: [] });
  assert.equal(parsePortsInput("8080,,9090").ok, false);
  assert.equal(parsePortsInput("8080,").ok, false);
  assert.deepEqual(parsePortsInput("8080, 9090"), { ok: true, ports: [8080, 9090] });
  for (const bad of ["70000", "0", "65536", "8080.5"]) {
    const raw = bad === "70000" ? "8080, 70000" : bad;
    assert.deepEqual(parsePortsInput(raw), { ok: false, error: `Invalid port ${bad}: ports must be whole numbers from 1 through 65535.` });
  }
  for (const bad of ["two", "0", "-1", "1.5"]) {
    assert.deepEqual(parsePositiveIntInput(bad, "width"), { ok: false, error: `Invalid width “${bad}”: enter a positive whole number.` });
  }
  assert.deepEqual(parsePositiveIntInput("nope", "expected RSS"), { ok: false, error: "Invalid expected RSS “nope”: enter a positive whole number." });
  assert.deepEqual(parsePositiveIntInput("3", "width"), { ok: true, value: 3 });
  const draft = { ports: [8080, 9090], width: 2, rssMiB: 1024 };
  const rejected = parsePortsInput("8080, 70000");
  if (rejected.ok) draft.ports = rejected.ports;
  assert.deepEqual(draft, { ports: [8080, 9090], width: 2, rssMiB: 1024 });
  const accepted = parsePortsInput("8080, 4200");
  if (accepted.ok) draft.ports = accepted.ports;
  assert.deepEqual(draft, { ports: [8080, 4200], width: 2, rssMiB: 1024 });
});

test("S12 repeat detection reads files without executing a compose health command", () => {
  const fx = makeWorkspaceFixture();
  assert.deepEqual(detectStackRecipe(fx.services.api), detectStackRecipe(fx.services.api));
  const dir = tempDir("recipe-no-exec-");
  writeFileSync(join(dir, "docker-compose.yml"), 'services:\n  app:\n    healthcheck:\n      test: ["CMD", "touch", "ran-health"]\n');
  assert.equal(detectStackRecipe(dir)?.health, "touch ran-health");
  assert.equal(existsSync(join(dir, "ran-health")), false);
});
