import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { realProbe } from "../../src/routing/probe.ts";
import { reservePort } from "../helpers/ports.ts";
import { tempDir } from "../helpers/tmp.ts";

async function serve(handler: Parameters<typeof createServer>[1], port = 0) {
  const server = createServer(handler);
  await new Promise<void>((r, fail) => { server.once("error", fail); server.listen(port, "127.0.0.1", r); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/models`;
  return { url, close: () => (server.closeAllConnections(), new Promise<void>((r) => server.close(() => r()))) };
}

test("onPath finds executables on env.PATH only", () => {
  const dir = tempDir("maestro-path-");
  writeFileSync(join(dir, "fakebin"), "#!/bin/sh\n");
  chmodSync(join(dir, "fakebin"), 0o755);
  writeFileSync(join(dir, "notexec"), "x");
  chmodSync(join(dir, "notexec"), 0o644);
  const p = realProbe({ PATH: `/nonexistent:${dir}` });
  assert.equal(p.onPath("fakebin"), true);
  assert.equal(p.onPath("notexec"), false);
  assert.equal(p.onPath("missing"), false);
  assert.equal(realProbe({}).onPath("fakebin"), false);
});

test("S14: a tier without a health URL is reachable only when its binary is on PATH", () => {
  const dir = tempDir("maestro-path-only-");
  writeFileSync(join(dir, "worker"), "#!/bin/sh\n");
  chmodSync(join(dir, "worker"), 0o755);
  const p = realProbe({ PATH: dir });
  assert.equal(p.onPath("worker"), true);
  assert.equal(p.onPath("missing"), false);
});

test("healthy: 200 true, 500 false, refused false", async () => {
  // ok's port is probed again after close, so it must not be a released listen(0) port that a
  // concurrent listen(0) could take and answer on (#347).
  const ok = await serve((_q, s) => s.end("{}"), await reservePort());
  const bad = await serve((_q, s) => ((s.statusCode = 500), s.end("no")));
  const p = realProbe({});
  assert.equal(await p.healthy(ok.url, 2000), true);
  assert.equal(await p.healthy(bad.url, 2000), false);
  await ok.close();
  assert.equal(await p.healthy(ok.url, 2000), false);
  await bad.close();
});

// S14
test("healthy: a server trickling one byte per 500 ms times out within 2.2 s", async () => {
  const s = await serve((_q, res) => {
    res.writeHead(200, { "content-length": "1000" });
    const t = setInterval(() => res.write("x"), 500);
    res.on("close", () => clearInterval(t));
  });
  const start = Date.now();
  assert.equal(await realProbe({}).healthy(s.url, 2000), false);
  assert.ok(Date.now() - start < 2200, `took ${Date.now() - start} ms`);
  await s.close();
});

test("F2 S15 realHostProbe parses proc load, available memory, and injected cores", async () => {
  const { realHostProbe } = await import("../../src/routing/probe.ts");
  const probe = realHostProbe({
    readProc: (path) => path === "/proc/loadavg" ? "2.75 1.20 0.80 1/100 42" : "MemTotal: 16384 kB\nMemAvailable: 4096 kB\n",
    loadavg: () => [99],
    freemem: () => 99,
    availableParallelism: () => 6,
    platform: "linux",
  });

  assert.equal(probe.load1(), 2.75);
  assert.equal(probe.freeMemBytes(), 4096 * 1024);
  assert.equal(probe.cores(), 6);
});

test("F2 S16 realHostProbe uses only meaningful os fallbacks for missing proc files", async () => {
  const { realHostProbe } = await import("../../src/routing/probe.ts");
  const probe = realHostProbe({
    readProc: () => null,
    loadavg: () => [0, 0, 0],
    freemem: () => 0,
    availableParallelism: () => 4,
    platform: "linux",
  });
  assert.equal(probe.load1(), 0);
  assert.equal(probe.freeMemBytes(), 0);

  const invalid = realHostProbe({
    readProc: () => null,
    loadavg: () => [Number.POSITIVE_INFINITY, 0, 0],
    freemem: () => -1,
    availableParallelism: () => 4,
    platform: "linux",
  });
  assert.equal(invalid.load1(), null);
  assert.equal(invalid.freeMemBytes(), null);
});

test("F2 S17 realHostProbe treats readable malformed proc data as unknown without fallback", async () => {
  const { realHostProbe } = await import("../../src/routing/probe.ts");
  const cases = [
    { load: "", mem: "", expectedLoad: null, expectedMem: null },
    { load: "busy 1 2 3", mem: "MemAvailable: many kB", expectedLoad: null, expectedMem: null },
    { load: "NaN 1 2 3", mem: "MemAvailable: Infinity kB", expectedLoad: null, expectedMem: null },
    { load: "-0.1 1 2 3", mem: "MemAvailable: -1 kB", expectedLoad: null, expectedMem: null },
  ];

  for (const item of cases) {
    const probe = realHostProbe({
      readProc: (path) => path === "/proc/loadavg" ? item.load : item.mem,
      loadavg: () => [7],
      freemem: () => 700,
      availableParallelism: () => 2,
      platform: "linux",
    });
    assert.equal(probe.load1(), item.expectedLoad);
    assert.equal(probe.freeMemBytes(), item.expectedMem);
  }
});

test("F2 S18 realHostProbe treats Windows zero load averages as unknown", async () => {
  const { realHostProbe } = await import("../../src/routing/probe.ts");
  const probe = realHostProbe({
    readProc: () => null,
    loadavg: () => [0, 0, 0],
    freemem: () => 1024,
    availableParallelism: () => 8,
    platform: "win32",
  });
  assert.equal(probe.load1(), null);
});

test("realHostProbe derives busy cores from /proc/stat with deterministic sampling", async () => {
  const { realHostProbe } = await import("../../src/routing/probe.ts");
  const samples = ["cpu 100 0 100 700 100 0 0 0 0 0\n", "cpu 150 0 130 800 120 0 0 0 0 0\n"];
  let reads = 0;
  let now = 0;
  const sleeps: number[] = [];
  const probe = realHostProbe({
    readProc: (path) => path === "/proc/stat" ? samples[reads++] ?? null : null,
    availableParallelism: () => 4,
    loadavg: () => [0], freemem: () => 0, platform: "linux",
    now: () => now,
    sleepSync: (ms) => { sleeps.push(ms); now += ms; },
  });
  assert.equal(probe.cpuBusy?.(), 1.6); // 80 busy ticks / 200 total ticks * 4 cores; iowait is idle.
  assert.deepEqual(sleeps, [250]);
  assert.equal(reads, 2);
  assert.equal(probe.cpuBusy?.(), 1.6);
  assert.equal(reads, 2);
});

test("realHostProbe cpuBusy samples a new delta after MIN_WINDOW and reboots stale samples", async () => {
  const { realHostProbe } = await import("../../src/routing/probe.ts");
  const samples = [
    "cpu 100 0 100 700 100 0 0 0 0 0\n", "cpu 150 0 130 800 120 0 0 0 0 0\n",
    "cpu 200 0 160 900 140 0 0 0 0 0\n", "cpu 250 0 190 1000 160 0 0 0 0 0\n",
    "cpu 300 0 220 1100 180 0 0 0 0 0\n",
  ];
  let reads = 0;
  let now = 0;
  const sleeps: number[] = [];
  const probe = realHostProbe({
    readProc: (path) => path === "/proc/stat" ? samples[reads++] ?? null : null,
    availableParallelism: () => 4, now: () => now,
    sleepSync: (ms) => { sleeps.push(ms); now += ms; },
  });
  assert.equal(probe.cpuBusy?.(), 1.6);
  now += 499;
  assert.equal(probe.cpuBusy?.(), 1.6);
  assert.equal(reads, 2);
  now += 1;
  assert.equal(probe.cpuBusy?.(), 1.6);
  assert.equal(reads, 3);
  now += 60_001;
  assert.equal(probe.cpuBusy?.(), 1.6);
  assert.equal(reads, 5);
  assert.deepEqual(sleeps, [250, 250]);
});

test("realHostProbe cpuBusy returns null for unreadable or malformed proc stat", async () => {
  const { realHostProbe } = await import("../../src/routing/probe.ts");
  for (const content of [null, "cpu invalid\n"]) {
    const probe = realHostProbe({ readProc: (path) => path === "/proc/stat" ? content : null, availableParallelism: () => 4, now: () => 0, sleepSync: () => {} });
    assert.equal(probe.cpuBusy?.(), null);
  }
  const thrown = realHostProbe({ readProc: () => { throw new Error("unreadable"); }, availableParallelism: () => 4, now: () => 0, sleepSync: () => {} });
  assert.equal(thrown.cpuBusy?.(), null);
});

test("realHostProbe without IO reuses its shared instance", async () => {
  const { realHostProbe } = await import("../../src/routing/probe.ts");
  assert.equal(realHostProbe(), realHostProbe());
});

test("#291 realHostProbe cpuBusy never blocks when /proc/stat is unreadable", async () => {
  const { realHostProbe } = await import("../../src/routing/probe.ts");
  const sleeps: number[] = [];
  let now = 0;
  const probe = realHostProbe({ readProc: () => null, availableParallelism: () => 4, now: () => now, sleepSync: (ms) => { sleeps.push(ms); now += ms; } });
  for (let i = 0; i < 5; i += 1) { assert.equal(probe.cpuBusy?.(), null); now += 1_000; }
  assert.deepEqual(sleeps, []);
});
