import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { reservePort } from "./ports.ts";
import { tempDir } from "./tmp.ts";

function bounds(range: string): [number, number] {
  return range.split("-").map(Number) as [number, number];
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
  const range = "31000-31019";
  // Another test file in this run already holds 31000-31004.
  mkdirSync(dir, { recursive: true });
  for (let port = 31000; port <= 31004; port++) writeFileSync(join(dir, String(port)), "1");
  const ports = await Promise.all(Array.from({ length: 15 }, () => reservePort({ range, dir })));
  assert.equal(new Set(ports).size, 15);
  for (const port of ports) assert.ok(port >= 31005 && port <= 31019, `${port} was reserved elsewhere or is out of range`);
  await assert.rejects(reservePort({ range, dir }), /no free fixture port/);
});

test("reservations from separate test processes never share a port", async () => {
  const dir = tempDir("maestro-fixture-ports-");
  const range = "31020-31039";
  const script = `import { reservePort } from './test/helpers/ports.ts'; const ports = []; for (let i = 0; i < 10; i++) ports.push(await reservePort({ range: ${JSON.stringify(range)}, dir: ${JSON.stringify(dir)} })); console.log(JSON.stringify(ports));`;
  const child = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env: process.env, encoding: "utf8" })) as number[];
  const mine = await Promise.all(Array.from({ length: 10 }, () => reservePort({ range, dir })));
  assert.equal(new Set([...child, ...mine]).size, 20);
});

test("reservePort skips a port something already listens on", async () => {
  const dir = tempDir("maestro-fixture-ports-");
  const occupant = createServer();
  await new Promise<void>((resolve, reject) => { occupant.once("error", reject); occupant.listen(31040, "127.0.0.1", resolve); });
  try {
    assert.equal(await reservePort({ range: "31040-31041", dir }), 31041);
  } finally { await new Promise((resolve) => occupant.close(resolve)); }
});
