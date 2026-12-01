import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { DEFAULT_PORT_RANGE } from "../../src/config/schema.ts";
import { UsageError } from "../../src/dispatch/launch.ts";
import { assignPorts, firstBlock, portsFor } from "../../src/ports/assign.ts";
import { BLOCKED_PORTS, fetchBlocked } from "../../src/ports/blocked.ts";
import { ENV_FILE } from "../../src/ports/envfile.ts";
import type { PortProbe } from "../../src/ports/probe.ts";
import { namedWorktreePath } from "../../src/worktree/manage.ts";
import { git } from "../../src/worktree/worktree.ts";
import { commitInit, CONFIG, makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

/** Start of the fixtures' port range: MAESTRO_PORTS_RANGE from test/global-setup.ts (#142). */
const [LO, HI] = process.env.MAESTRO_PORTS_RANGE?.split("-").map(Number) ?? DEFAULT_PORT_RANGE;
/** Port blocks in that range (block 10); each test run claims its own slice of the test range (#160). */
const BLOCKS = (HI! - LO! + 1) / 10;

const services = CONFIG.replace("multiplexer: none\n", "multiplexer: none\nservices: {web: 3000, api: 4000}\n");
const free: PortProbe = { isFree: async () => true };
const badPortRange = { range: [10000, 10999] as [number, number], block: 10 };
function project(config = services) {
  const p = makeProject(config);
  commitInit(p.root);
  const add = (branch: string, path = namedWorktreePath(p.root, branch)) => {
    git(p.root, p.ctx().env, "worktree", "add", "-b", branch, path);
    return path;
  };
  return { p, add, ctx: () => p.ctx({ ports: free }) };
}

test("firstBlock is deterministic from the raw branch name", () => {
  assert.equal(firstBlock("feat/x", 1000), 925);
  assert.equal(firstBlock("feat/y", 1000), 306);
  assert.equal(firstBlock("feat/x", 1000), firstBlock("feat/x", 1000));
  assert.notEqual(firstBlock("feat/x", 1000), firstBlock("feat/y", 1000));
  assert.ok(firstBlock("feat/x", 1000) >= 0 && firstBlock("feat/x", 1000) < 1000);
});

test("fetchBlocked recognizes the WHATWG bad-port list", () => {
  assert.equal(fetchBlocked(10080), true);
  assert.equal(fetchBlocked(6000), true);
  assert.equal(fetchBlocked(6665), true);
  assert.equal(fetchBlocked(6679), true);
  assert.equal(fetchBlocked(10081), false);
  assert.equal(fetchBlocked(20000), false);
});

// Guards against the list drifting from the fetch that serve's health check uses (#172).
test("fetch itself refuses every assignable blocked port", async () => {
  for (const port of [...BLOCKED_PORTS].filter((port) => port >= 1024)) {
    const error = await fetch(`http://127.0.0.1:${port}/`).then(() => undefined, (e: unknown) => e);
    assert.equal((error as { cause?: { message?: string } } | undefined)?.cause?.message, "bad port", `port ${port}`);
  }
});

test("fresh allocation skips a block containing a fetch-blocked service port", async () => {
  const { p, add } = project();
  const branch = "feat/bad-port-60";
  const path = add(branch);
  const ctx = p.ctx({ ports: free, cfg: { ...p.ctx().cfg, ports: badPortRange } });
  assert.equal(firstBlock(branch, 100), 8);
  const out = await assignPorts(ctx, { path, branch });
  assert.equal(out.ports.web, 10090);
  assert.equal(Object.values(out.ports).includes(10080), false);
});

test("existing allocation skips a fetch-blocked port when adding a service", async () => {
  const { p, add } = project();
  const branch = "feat/existing-bad-port";
  const path = add(branch);
  p.store.ports.insert([
    { branch, service: "web", port: 10078 },
    { branch, service: "api", port: 10079 },
  ], Date.now());
  const ctx = p.ctx({ ports: free, cfg: { ...p.ctx().cfg, ports: badPortRange } });
  const out = await assignPorts(ctx, { path, branch, services: ["redis"] });
  assert.equal(out.ports.redis, 10081);
});

test("linked worktree gets hashed block and writes all vars", async () => {
  const { p, add, ctx } = project();
  const path = add("feat/x");
  const result = await assignPorts(ctx(), { path, branch: "feat/x" });
  const base = LO + 10 * firstBlock("feat/x", BLOCKS);
  assert.deepEqual(result, { branch: "feat/x", path, ports: { web: base, api: base + 1 }, env_file: join(path, ENV_FILE) });
  assert.equal(readFileSync(result.env_file, "utf8").includes(`WEB_PORT=${base}\nAPI_PORT=${base + 1}\n`), true);
});

test("second call is stable and adds extra services at the next offset", async () => {
  const { p, add, ctx } = project();
  const path = add("feat/x");
  const first = await assignPorts(ctx(), { path, branch: "feat/x" });
  const next = await assignPorts(ctx(), { path, branch: "feat/x", services: ["redis"] });
  assert.deepEqual(next.ports, { ...first.ports, redis: first.ports.api! + 1 });
  assert.equal(p.store.ports.list("feat/x").length, 3);
});

test("duplicate and configured names give one port", async () => {
  const { p, add, ctx } = project();
  const path = add("feat/x");
  const out = await assignPorts(ctx(), { path, branch: "feat/x", services: ["web", "web", "redis", "redis"] });
  assert.equal(Object.keys(out.ports).length, 3);
  assert.equal(p.store.ports.list("feat/x").length, 3);
});

test("slash and dash branches are independent", async () => {
  const { p, add, ctx } = project();
  const slash = add("feat/x", join(p.root, "slash"));
  const dash = add("feat-x", join(p.root, "dash"));
  const a = await assignPorts(ctx(), { path: slash, branch: "feat/x" });
  const b = await assignPorts(ctx(), { path: dash, branch: "feat-x" });
  assert.equal(a.ports.web, LO + 10 * firstBlock("feat/x", BLOCKS));
  assert.equal(b.ports.web, LO + 10 * firstBlock("feat-x", BLOCKS));
  assert.equal(p.store.ports.list("feat/x").length, 2);
  assert.equal(p.store.ports.list("feat-x").length, 2);
});

test("block held by another branch is skipped", async () => {
  const { p, add, ctx } = project();
  const path = add("feat/x");
  const base = LO + 10 * firstBlock("feat/x", BLOCKS);
  p.store.ports.insert([{ branch: "other", service: "web", port: base }], Date.now());
  const out = await assignPorts(ctx(), { path, branch: "feat/x" });
  assert.equal(out.ports.web, LO + 10 * ((firstBlock("feat/x", BLOCKS) + 1) % BLOCKS));
});

test("busy port is skipped", async () => {
  const { p, add } = project();
  const path = add("feat/x");
  const base = LO + 10 * firstBlock("feat/x", BLOCKS);
  const probe: PortProbe = { isFree: async (port) => port !== base };
  const out = await assignPorts(p.ctx({ ports: probe }), { path, branch: "feat/x" });
  assert.equal(out.ports.web, LO + 10 * ((firstBlock("feat/x", BLOCKS) + 1) % BLOCKS));
});

test("wraps past the last block", async () => {
  const { p, add } = project();
  const branch = Array.from({ length: 100 }, (_, i) => `b${i}`).find((b) => firstBlock(b, 3) === 2)!;
  const path = add(branch);
  p.store.ports.insert([{ branch: "other", service: "web", port: 20020 }], Date.now());
  const ctx = p.ctx({ ports: free, cfg: { ...p.ctx().cfg, ports: { range: [20000, 20029], block: 10 } } });
  assert.equal((await assignPorts(ctx, { path, branch })).ports.web, 20000);
});

test("range exhausted throws UsageError", async () => {
  const { p, add } = project();
  const path = add("feat/x");
  p.store.ports.insert([{ branch: "other", service: "web", port: 20000 }], Date.now());
  const ctx = p.ctx({ ports: free, cfg: { ...p.ctx().cfg, ports: { range: [20000, 20009], block: 10 } } });
  await assert.rejects(assignPorts(ctx, { path, branch: "feat/x" }), (e: unknown) => e instanceof UsageError && /no free port block/.test(e.message));
});

test("full block throws UsageError", async () => {
  const { p, add } = project();
  const path = add("feat/x");
  const ctx = p.ctx({ ports: free, cfg: { ...p.ctx().cfg, ports: { range: [20000, 20005], block: 2 } } });
  await assignPorts(ctx, { path, branch: "feat/x" });
  await assert.rejects(assignPorts(ctx, { path, branch: "feat/x", services: ["redis"] }), (e: unknown) => e instanceof UsageError && /full/.test(e.message));
});

test("range change does not move an existing branch", async () => {
  const { p, add, ctx } = project();
  const path = add("feat/x");
  const first = await assignPorts(ctx(), { path, branch: "feat/x" });
  const changed = p.ctx({ ports: free, cfg: { ...p.ctx().cfg, ports: { range: [30000, 30099], block: 10 } } });
  assert.deepEqual((await assignPorts(changed, { path, branch: "feat/x" })).ports, first.ports);
});

test("a larger block does not reuse a port held by another branch", async () => {
  const { p, add, ctx } = project();
  const path = add("feat/x");
  const first = await assignPorts(ctx(), { path, branch: "feat/x" });
  const base = first.ports.web!;
  p.store.ports.insert([{ branch: "other", service: "redis", port: base + 2 }], Date.now());
  const changed = p.ctx({ ports: free, cfg: { ...p.ctx().cfg, ports: { range: [20000, 29999], block: 20 } } });
  const next = await assignPorts(changed, { path, branch: "feat/x", services: ["redis"] });
  assert.equal(next.ports.redis, base + 3);
  assert.equal(p.store.ports.list("other")[0]?.port, base + 2);
});

test("race retries after a conflicting insert", async () => {
  const { p, add } = project();
  const path = add("feat/x");
  const base = LO + 10 * firstBlock("feat/x", BLOCKS);
  let called = false;
  const probe: PortProbe = { isFree: async () => {
    if (!called) { called = true; p.store.ports.insert([{ branch: "other", service: "web", port: base }], Date.now()); }
    return true;
  } };
  const out = await assignPorts(p.ctx({ ports: probe }), { path, branch: "feat/x" });
  assert.equal(out.ports.web, LO + 10 * ((firstBlock("feat/x", BLOCKS) + 1) % BLOCKS));
  assert.equal(p.store.ports.list("other")[0]?.port, base);
});

test("main checkout gets defaults and stores nothing", async () => {
  const { p, ctx } = project();
  const branch = git(p.root, ctx().env, "branch", "--show-current");
  const out = await assignPorts(ctx(), { path: p.root, branch });
  assert.deepEqual(out.ports, { web: 3000, api: 4000 });
  assert.deepEqual(p.store.ports.list(), []);
});

test("main checkout reached through a symlink gets defaults and stores nothing", async () => {
  const { p, ctx } = project();
  const alias = join(tempDir("maestro-alias-"), "checkout");
  symlinkSync(p.root, alias, "dir");
  const out = await assignPorts(ctx(), { path: alias, branch: "main" });
  assert.deepEqual(out.ports, { web: 3000, api: 4000 });
  assert.deepEqual(p.store.ports.list(), []);
});

test("main checkout unknown service throws", async () => {
  const { p, ctx } = project();
  await assert.rejects(assignPorts(ctx(), { path: p.root, branch: "main", services: ["redis"] }), /no default port/);
});

test("main checkout with no services returns empty ports and header-only file", async () => {
  const { p, ctx } = project(CONFIG);
  const out = await assignPorts(ctx(), { path: p.root, branch: "main" });
  assert.deepEqual(out.ports, {});
  assert.deepEqual(p.store.ports.list(), []);
  assert.equal(readFileSync(out.env_file, "utf8"), "# maestro ports rewrites the *_PORT lines on each run; other variables and comments are kept.\n");
});

test("portsFor resolves cwd and branch and rejects an unknown branch", async () => {
  const { p, add, ctx } = project();
  const path = add("feat/x");
  assert.equal((await portsFor(ctx(), { cwd: path })).path, path);
  assert.equal((await portsFor(ctx(), { cwd: p.root, branch: "feat/x" })).path, path);
  const missing = namedWorktreePath(p.root, "feat/missing");
  await assert.rejects(portsFor(ctx(), { cwd: p.root, branch: "feat/missing" }), (e: unknown) => e instanceof UsageError && /no worktree for branch feat\/missing/.test(e.message));
  assert.equal(existsSync(join(missing, ENV_FILE)), false);
  assert.deepEqual(p.store.ports.list("feat/missing"), []);
});

test("portsFor finds a named worktree through a symlinked project parent", async () => {
  const { p, add, ctx } = project();
  const path = add("feat/x");
  const aliasParent = join(tempDir("maestro-alias-"), "parent");
  symlinkSync(dirname(p.root), aliasParent, "dir");
  const aliasRoot = join(aliasParent, basename(p.root));
  const aliased = p.ctx({ ports: free, cfg: { ...ctx().cfg, mainCheckout: aliasRoot } });
  const out = await portsFor(aliased, { cwd: aliasRoot, branch: "feat/x" });
  assert.equal(out.path, namedWorktreePath(aliasRoot, "feat/x"));
  assert.equal(out.ports.web, LO + 10 * firstBlock("feat/x", BLOCKS));
  assert.equal(existsSync(join(path, ENV_FILE)), true);
});

test("invalid service names throw UsageError", async () => {
  const { p, add, ctx } = project();
  const path = add("feat/x");
  await assert.rejects(assignPorts(ctx(), { path, branch: "feat/x", services: ["Bad"] }), UsageError);
});
