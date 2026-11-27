import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { reservePort } from "./ports.ts";
import { tempDir } from "./tmp.ts";

function bounds(range: string): [number, number] {
  return range.split("-").map(Number) as [number, number];
}

/**
 * Ports `offset` to `offset + count - 1` below the top of this run's own fixture slice. reservePort
 * fills a slice from the bottom, so these tests stay clear of this run's real reservations, and
 * other runs hold other slices. Ports in another slot would collide with a concurrent run (#340).
 */
function ownTopRange(offset: number, count: number): [string, number] {
  const hi = bounds(process.env.MAESTRO_TEST_FIXTURE_PORTS ?? "")[1] - offset;
  const lo = hi - count + 1;
  return [`${lo}-${hi}`, lo];
}

/** The kernel's ephemeral range, which `listen(0)` and outgoing connections draw from (#340). */
function ephemeralRange(): [number, number] {
  try { return readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/).map(Number) as [number, number]; }
  catch { return [32768, 60999]; }
}

// A fixture port released by `listen(0)` and bound again later can be taken in between by any
// concurrent `listen(0)` or outgoing connection; host.test.ts S12 lost its docs port that way (#340).
test("reservePort hands out ports from this run's fixture range, outside the ephemeral range", async () => {
  const range = process.env.MAESTRO_TEST_FIXTURE_PORTS ?? "";
  const [lo, hi] = bounds(range);
  const [ephemeralLo, ephemeralHi] = ephemeralRange();
  assert.ok(hi < ephemeralLo || lo > ephemeralHi, `fixture range ${range} overlaps the ephemeral range ${ephemeralLo}-${ephemeralHi}`);
  const port = await reservePort();
  assert.ok(port >= lo && port <= hi, `${port} is outside ${range}`);
});

test("concurrent reservations never share a port and skip ports reserved by another test file", async () => {
  const dir = tempDir("maestro-fixture-ports-");
  const [range, lo] = ownTopRange(0, 20);
  // Another test file in this run already holds the first five.
  mkdirSync(dir, { recursive: true });
  for (let port = lo; port < lo + 5; port++) writeFileSync(join(dir, String(port)), "1");
  const ports = await Promise.all(Array.from({ length: 15 }, () => reservePort({ range, dir })));
  assert.equal(new Set(ports).size, 15);
  for (const port of ports) assert.ok(port >= lo + 5 && port < lo + 20, `${port} was reserved elsewhere or is out of range`);
  await assert.rejects(reservePort({ range, dir }), /no free fixture port/);
});

test("reservations from separate test processes never share a port", async () => {
  const dir = tempDir("maestro-fixture-ports-");
  const [range] = ownTopRange(20, 20);
  const script = `import { reservePort } from './test/helpers/ports.ts'; const ports = []; for (let i = 0; i < 10; i++) ports.push(await reservePort({ range: ${JSON.stringify(range)}, dir: ${JSON.stringify(dir)} })); console.log(JSON.stringify(ports));`;
  // The child and this process reserve from the same directory at the same time.
  const [child, mine] = await Promise.all([
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env: process.env, encoding: "utf8" })
      .then(({ stdout }) => JSON.parse(stdout) as number[]),
    (async () => { const ports: number[] = []; for (let i = 0; i < 10; i++) ports.push(await reservePort({ range, dir })); return ports; })(),
  ]);
  assert.equal(new Set([...child, ...mine]).size, 20);
});

test("reservePort skips a port something already listens on", async () => {
  const dir = tempDir("maestro-fixture-ports-");
  const [range, lo] = ownTopRange(40, 2);
  const occupant = createServer();
  await new Promise<void>((resolve, reject) => { occupant.once("error", reject); occupant.listen(lo, "127.0.0.1", resolve); });
  try {
    assert.equal(await reservePort({ range, dir }), lo + 1);
  } finally { await new Promise((resolve) => occupant.close(resolve)); }
});
