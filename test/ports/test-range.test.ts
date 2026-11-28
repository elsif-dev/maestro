import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer, type AddressInfo, type Server } from "node:net";
import { test } from "node:test";
import { DEFAULT_PORT_RANGE } from "../../src/config/schema.ts";
import { makeProject } from "../helpers/project.ts";
import { claimPortSlot, PORT_SLOTS, type PortSlot, releasePortSlot, TEST_FIXTURE_PORT_RANGE, TEST_PORT_RANGE } from "../global-setup.ts";

// Live worktree servers (`maestro serve` from start_work, service ports) take ports from the
// default range, and a test's temporary store cannot see them, so a test that shared that range
// could probe a port free and then lose it to a live server before binding (#142).
test("tests take ports from a range disjoint from the default range live servers use", () => {
  const p = makeProject();
  try {
    const [lo, hi] = p.ctx().cfg.ports.range;
    const [defaultLo, defaultHi] = DEFAULT_PORT_RANGE;
    assert.ok(hi < defaultLo || lo > defaultHi, `test range ${lo}-${hi} overlaps the default ${defaultLo}-${defaultHi}`);
    // Subprocesses (the CLI, MCP server) load their own config from the fixture env, so it must carry the range too.
    assert.equal(p.ctx().env.MAESTRO_PORTS_RANGE, `${lo}-${hi}`);
  } finally { p.store.close(); }
});

/** `count` ports that were free a moment ago, as stand-in lock ports so these tests never hold a real run's slot. */
async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise<Server>((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => resolve(server));
  })));
  const ports = servers.map((server) => (server.address() as AddressInfo).port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

function bounds(range: string): [number, number] {
  return range.split("-").map(Number) as [number, number];
}

// Each test run has its own temporary store, so two concurrent runs cannot see each other's
// port rows; with one shared range they hash a fixture branch to the same block, both probe it
// free, and the slower run fails to bind (#160). Each run therefore claims its own slot.
test("concurrent test runs claim disjoint port slots inside the test range", async () => {
  const ports = await freePorts(PORT_SLOTS);
  const lockPort = (n: number) => ports[n]!;
  const [poolLo, poolHi] = bounds(TEST_PORT_RANGE);
  const [a, b] = await Promise.all([claimPortSlot(lockPort), claimPortSlot(lockPort)]);
  try {
    const [aLo, aHi] = bounds(a.range);
    const [bLo, bHi] = bounds(b.range);
    for (const [lo, hi] of [[aLo, aHi], [bLo, bHi]]) {
      assert.ok(lo! >= poolLo && hi! <= poolHi, `${lo}-${hi} is outside ${TEST_PORT_RANGE}`);
      assert.equal((hi! - lo! + 1) % 10, 0);
    }
    assert.ok(aHi < bLo || bHi < aLo, `${a.range} overlaps ${b.range}`);
    const [fixtureLo, fixtureHi] = bounds(TEST_FIXTURE_PORT_RANGE);
    const [afLo, afHi] = bounds(a.fixtures);
    const [bfLo, bfHi] = bounds(b.fixtures);
    for (const [lo, hi] of [[afLo, afHi], [bfLo, bfHi]])
      assert.ok(lo! >= fixtureLo && hi! <= fixtureHi, `${lo}-${hi} is outside ${TEST_FIXTURE_PORT_RANGE}`);
    assert.ok(afHi < bfLo || bfHi < afLo, `${a.fixtures} overlaps ${b.fixtures}`);

    const first = a.range < b.range ? a : b;
    releasePortSlot(first);
    await new Promise((resolve) => first.lock.once("close", resolve));
    const c = await claimPortSlot(lockPort);
    assert.equal(c.range, first.range, "a released slot is free again");
    releasePortSlot(c);
  } finally { releasePortSlot(a); releasePortSlot(b); }
});

test("a port slot held by an exited run is free, and a full pool is an error", async () => {
  const ports = await freePorts(PORT_SLOTS);
  const lockPort = (n: number) => ports[n]!;
  // A child run claims slot 0 and exits without releasing it.
  const script = `import { claimPortSlot } from './test/global-setup.ts'; await claimPortSlot((n) => ${JSON.stringify(ports)}[n]); process.exit(0);`;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env: process.env });
  const live: PortSlot[] = [];
  try {
    for (let n = 0; n < PORT_SLOTS; n++) live.push(await claimPortSlot(lockPort));
    assert.equal(bounds(live[0]!.range)[0], bounds(TEST_PORT_RANGE)[0], "the exited run's slot 0 is free");
    assert.equal(new Set(live.map((s) => s.range)).size, PORT_SLOTS);
    await assert.rejects(claimPortSlot(lockPort), /port slots/);
  } finally { for (const slot of live) releasePortSlot(slot); }
});
test("this run's fixtures use one claimed slot of the test range", () => {
  const [lo, hi] = bounds(process.env.MAESTRO_PORTS_RANGE ?? "");
  const [poolLo, poolHi] = bounds(TEST_PORT_RANGE);
  assert.ok(lo >= poolLo && hi <= poolHi, `${lo}-${hi} is outside ${TEST_PORT_RANGE}`);
  assert.equal(hi - lo + 1, (poolHi - poolLo + 1) / PORT_SLOTS);
});

// Fixture ports a test picks itself (`reservePort`) must not come from the kernel's ephemeral
// range, where a concurrent `listen(0)` or outgoing connection can take a released port before
// the test binds it again (#340), nor overlap the store-assigned test range or the live default.
test("fixture ports come from a pool outside the ephemeral, test and default ranges", () => {
  const [lo, hi] = bounds(TEST_FIXTURE_PORT_RANGE);
  const [testLo, testHi] = bounds(TEST_PORT_RANGE);
  const [defaultLo, defaultHi] = DEFAULT_PORT_RANGE;
  assert.ok(hi < 32768, `${TEST_FIXTURE_PORT_RANGE} reaches the Linux ephemeral range`);
  assert.ok(lo > 1024, `${TEST_FIXTURE_PORT_RANGE} uses privileged ports`);
  assert.ok(hi < testLo || lo > testHi, `${TEST_FIXTURE_PORT_RANGE} overlaps ${TEST_PORT_RANGE}`);
  assert.ok(hi < defaultLo || lo > defaultHi, `${TEST_FIXTURE_PORT_RANGE} overlaps the default ${defaultLo}-${defaultHi}`);
  assert.equal((hi - lo + 1) % PORT_SLOTS, 0);
});

test("this run's fixture ports are one slot of the fixture pool", () => {
  const [lo, hi] = bounds(process.env.MAESTRO_TEST_FIXTURE_PORTS ?? "");
  const [poolLo, poolHi] = bounds(TEST_FIXTURE_PORT_RANGE);
  assert.ok(lo >= poolLo && hi <= poolHi, `${lo}-${hi} is outside ${TEST_FIXTURE_PORT_RANGE}`);
  assert.equal(hi - lo + 1, (poolHi - poolLo + 1) / PORT_SLOTS);
});
