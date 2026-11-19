import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanSampleEnv, sampleCommand } from "../../src/runner/sample.ts";
import { main } from "../../src/cli/main.ts";
import { Writable } from "node:stream";
import { tempDir } from "../helpers/tmp.ts";

const node = (pid: number, ppid: number, cpu: number, rssBytes: number, start = String(pid), cutime = 0) => ({
  identity: { pid, start }, ppid, utime: cpu, stime: 0, cutime, cstime: 0, rssBytes,
});
const clock = (times: number[]) => { let i = 0; return { now: () => times[Math.min(i++, times.length - 1)]!, sleep: async (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) }; };

test("F3 sampler command env drops control tokens and preserves lease config", () => {
  const env = cleanSampleEnv({ MAESTRO_RUN_TOKEN: "x", MAESTRO_LEASE_ID: "x", MAESTRO_LEASE_PROOF: "x", MAESTRO_LEASE_NODE: "x", MAESTRO_LEASE_MAIN: "x", MAESTRO_LEASE_CAPACITY: "4", MAESTRO_SAMPLE_RUN: "x", KEEP: "yes" });
  assert.deepEqual(env, { MAESTRO_LEASE_CAPACITY: "4", KEEP: "yes" });
});

test("sample wall duration uses the injected monotonic clock", async () => {
  let tick = 0;
  const artifact = await sampleCommand({ command: "true", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" },
    reader: { read: () => ({ nodes: [] }) }, clock: { now: () => [1000, 1300][Math.min(tick++, 1)]!, sleep: async (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)) } });
  assert.equal(artifact.wallMs, 300);
});

test("F3 S2 summed live RSS", async () => {
  const snapshots = [
    { nodes: [node(1, 0, 0, 100), node(2, 1, 0, 700), node(3, 1, 0, 200)] },
    { nodes: [node(1, 0, 0, 100), node(2, 1, 0, 300), node(3, 1, 0, 500)] },
  ];
  const artifact = await sampleCommand({ command: "true", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" }, reader: { read: () => snapshots.shift()! }, clock: clock([10, 20, 20]) });
  assert.equal(artifact.peakRssBytes, 1000);
});

test("sampler retains a live reparented descendant and measures its later CPU and RSS", async () => {
  const snapshots = [
    { nodes: [node(1, 0, 5, 10), node(2, 1, 7, 20, "child")] },
    { nodes: [node(1, 0, 5, 10), node(2, 99, 9, 30, "child")] },
    { nodes: [node(1, 0, 5, 10), node(2, 99, 12, 40, "child")] },
  ];
  let snapshotIndex = 0;
  const result = await sampleCommand({ command: "sleep 0.03", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" },
    reader: { read: (_root, previouslySeen) => {
      const snapshot = snapshots[Math.min(snapshotIndex++, snapshots.length - 1)]!;
      return { nodes: snapshot.nodes.filter((n) => n.identity.pid === 1 || n.ppid === 1 || previouslySeen?.some((id) => id.pid === n.identity.pid && id.start === n.identity.start)) };
    } }, clock: clock([0, 20, 20]), intervalMs: 2 });
  assert.equal(result.complete, true);
  assert.equal(result.cpuMs, 17);
  assert.equal(result.peakRssBytes, 50);
});

test("sampler marks a live node with regressed cumulative CPU counters incomplete", async () => {
  const snapshots = [
    { nodes: [node(1, 0, 10, 10)] },
    { nodes: [node(1, 0, 8, 10)] },
  ];
  const result = await sampleCommand({ command: "true", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" },
    reader: { read: () => snapshots.shift()! }, clock: clock([0, 20, 20]) });
  assert.equal(result.complete, false);
});

test("F3 S3 reaped child and PID reuse", async () => {
  const snapshots = [
    { nodes: [node(1, 0, 5, 10), node(2, 1, 7, 10, "old")] },
    { nodes: [node(1, 0, 5, 10, "1", 7), node(2, 1, 1, 10, "new")] },
  ];
  const artifact = await sampleCommand({ command: "true", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" }, reader: { read: () => snapshots.shift()! }, clock: clock([0, 20, 20]) });
  assert.equal(artifact.cpuMs, 13);

  const reparentedSnapshots = [
    { nodes: [node(1, 0, 5, 10), node(2, 1, 7, 10, "old")] },
    { nodes: [node(1, 0, 5, 10)] },
  ];
  const reparented = await sampleCommand({ command: "true", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" }, reader: { read: () => reparentedSnapshots.shift()! }, clock: clock([0, 20, 20]) });
  assert.equal(reparented.cpuMs, 12);
});

test("F3 S3 vanished unreaped child stays provisionally counted", async () => {
  const snapshots = [
    { nodes: [node(1, 0, 5, 10), node(2, 1, 7, 10, "A")] },
    { nodes: [node(1, 0, 5, 10), node(3, 1, 3, 10, "C")] },
  ];
  const artifact = await sampleCommand({ command: "true", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" }, reader: { read: () => snapshots.shift()! }, clock: clock([0, 20, 20]) });
  assert.equal(artifact.cpuMs, 15);
});

test("F3 S3 ancestor reaped counter replaces provisional child CPU", async () => {
  const snapshots = [
    { nodes: [node(1, 0, 5, 10), node(2, 1, 7, 10, "A")] },
    { nodes: [node(1, 0, 5, 10)] },
    { nodes: [node(1, 0, 5, 10, "1", 7)] },
  ];
  let i = 0;
  const artifact = await sampleCommand({ command: "sleep 0.03", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" }, reader: { read: () => snapshots[Math.min(i++, 2)]! }, clock: clock([0, 20, 20]), intervalMs: 2 });
  assert.equal(artifact.cpuMs, 12);
});

test("F3 S3 partially reported reaped child is counted once", async () => {
  const snapshots = [
    { nodes: [node(1, 0, 5, 10), node(2, 1, 7, 10, "A")] },
    { nodes: [node(1, 0, 5, 10, "1", 4)] },
    { nodes: [node(1, 0, 5, 10, "1", 7)] },
  ];
  let i = 0;
  const artifact = await sampleCommand({ command: "sleep 0.03", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" }, reader: { read: () => snapshots[Math.min(i++, 2)]! }, clock: clock([0, 20, 20]), intervalMs: 2 });
  assert.equal(artifact.cpuMs, 12);
});

test("F3 S3 reaped counter also includes untracked child CPU", async () => {
  const snapshots = [
    { nodes: [node(1, 0, 5, 10), node(2, 1, 7, 10, "A")] },
    { nodes: [node(1, 0, 5, 10, "1", 10)] },
    { nodes: [node(1, 0, 5, 10, "1", 10)] },
  ];
  let i = 0;
  const artifact = await sampleCommand({ command: "sleep 0.03", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" }, reader: { read: () => snapshots[Math.min(i++, 2)]! }, clock: clock([0, 20, 20]), intervalMs: 2 });
  assert.equal(artifact.cpuMs, 15);
});

test("F3 S3 darwin ps snapshot", async () => {
  const { createDarwinReader } = await import("../../src/runner/sample-darwin.ts");
  let output = "10 1 00:00.05 100 Mon Nov 10 00:00:00 2026\n11 10 00:00.02 200 Mon Nov 10 00:00:01 2026\n";
  let actualArgs: string[] | undefined;
  const reader = createDarwinReader({ run: (args) => { actualArgs = args; return { stdout: output, status: 0 }; } });
  const root = { pid: 10, start: "Mon Nov 10 00:00:00 2026" };
  assert.deepEqual(reader.read(root).nodes.map((n) => n.identity.pid), [10, 11]);
  output = "10 1 00:00.05 100 Mon Nov 10 00:00:00 2026\n11 1 00:00.03 300 Mon Nov 10 00:00:01 2026\n";
  assert.deepEqual(reader.read(root, [root, { pid: 11, start: "Mon Nov 10 00:00:01 2026" }]).nodes.map((n) => n.identity.pid), [10, 11]);
  assert.deepEqual(actualArgs, ["-axo", "pid=,ppid=,time=,rss=,lstart="]);
});

test("Darwin reader resolves process identity with the snapshot start token", async () => {
  const { createDarwinReader } = await import("../../src/runner/sample-darwin.ts");
  const output = "10 1 00:00.05 100 Mon Nov 10 00:00:00 2026\n";
  const reader = createDarwinReader({ run: () => ({ stdout: output, status: 0 }) });
  assert.deepEqual(reader.identity?.(10), { pid: 10, start: "Mon Nov 10 00:00:00 2026" });
  assert.equal(reader.identity?.(11), null);

  const failed = createDarwinReader({ run: () => ({ stdout: "", status: 1 }) });
  assert.equal(failed.identity?.(10), null);
});

test("Darwin reader returns an error when ps execution throws", async () => {
  const { createDarwinReader } = await import("../../src/runner/sample-darwin.ts");
  const reader = createDarwinReader({ run: () => { throw new Error("ps failed"); } });
  const result = reader.read({ pid: 10, start: "start" });
  assert.ok("error" in result);
});

test("sample command waits for child when its identity cannot be resolved", async () => {
  const result = await sampleCommand({
    command: "sleep 0.02; exit 3", cwd: "/tmp", env: {},
    reader: { read: () => ({ error: "unreadable" }), identity: () => null },
    clock: clock([0, 1]),
  });
  assert.equal(result.complete, false);
  assert.equal(result.exitCode, 3);
  assert.equal(result.exitSignal, undefined);
});

test("sample command handles a reader throwing during polling", async () => {
  let reads = 0;
  const result = await sampleCommand({
    command: "sleep 0.04; exit 3", cwd: "/tmp", env: {},
    reader: {
      identity: () => ({ pid: 1, start: "start" }),
      read: () => {
        if (++reads > 1) throw new Error("reader failed");
        return { nodes: [] };
      },
    },
    clock: clock([0, 1]), intervalMs: 2,
  });
  assert.ok(reads > 1);
  assert.equal(result.complete, false);
  assert.equal(result.exitCode, 3);
});

test("F3 S4 incomplete reads and failed command", async () => {
  const { sampleCommand } = await import("../../src/runner/sample.ts");
  const result = await sampleCommand({ command: "exit 7", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" },
    reader: { read: () => ({ error: "unreadable" }) }, clock: clock([0, 1]) });
  assert.equal(result.complete, false);
  assert.equal(result.cpuMs, undefined);
});

test("sampler marks a Linux root stat read failure incomplete", async () => {
  const { createLinuxReader } = await import("../../src/runner/sample-linux.ts");
  const reader = createLinuxReader({ pageSize: 4096, ticksPerSecond: 100, readDir: () => ["100"], readText: () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  } });
  const result = await sampleCommand({ command: "true", cwd: "/tmp", env: {}, root: { pid: 100, start: "1" }, reader, clock: clock([0, 1]) });
  assert.equal(result.complete, false);
});

test("F3 S4 darwin ps incomplete", async () => {
  const { createDarwinReader } = await import("../../src/runner/sample-darwin.ts");
  const reader = createDarwinReader({ run: () => ({ stdout: "not ps output", status: 0 }) });
  assert.ok("error" in reader.read({ pid: 10, start: "x" }));
});

test("F3 S4 killed sampler", async () => {
  const { writeSampleArtifact } = await import("../../src/runner/sample.ts");
  const dir = (await import("../helpers/tmp.ts")).tempDir("f3-killed-");
  await assert.rejects(writeSampleArtifact(join(dir, "r.1.sample.0.json"), { complete: true } as never, { beforeRename: () => { throw new Error("killed"); } }));
  assert.equal(existsSync(join(dir, "r.1.sample.0.json")), false);
});

test("_sample runs a single configured command string as a shell command", async () => {
  const dir = (await import("../helpers/tmp.ts")).tempDir("f3-sample-cli-");
  const artifact = join(dir, "sample.json");
  const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const code = await main(["_sample", "--kind", "prepare", "--index", "0", "--artifact", artifact, "--run", "r", "--attempt", "1", "--checkout", dir, "--", "printf a >/dev/null && printf b >/dev/null"],
    { cwd: dir, env: {}, stdout: sink, stderr: sink });
  assert.equal(code, 0);
  const saved = JSON.parse(readFileSync(artifact, "utf8")) as { command: string; complete: boolean; exit_code: number };
  assert.equal(saved.command, "printf a >/dev/null && printf b >/dev/null");
  assert.equal(saved.complete, true);
  assert.equal(saved.exit_code, 0);
});

test("F8 S10 three-command load trail appends every command boundary", async () => {
  const dir = tempDir("f8-load-trail-");
  const trail = join(dir, "run.1.load-trail.json");
  const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
  for (let index = 0; index < 3; index++) {
    const code = await main(["_sample", "--kind", "prepare", "--index", String(index), "--artifact", join(dir, `sample-${index}.json`),
      "--run", "f8-three", "--attempt", "1", "--checkout", dir, "--load-threshold", "2", "--load-trail", trail, "--", "true"],
    { cwd: dir, env: {}, stdout: sink, stderr: sink });
    assert.equal(code, 0);
  }
  const entries = JSON.parse(readFileSync(trail, "utf8"));
  assert.ok(entries.length >= 3, "each invocation records its own start boundary");
  assert.deepEqual(entries.map((entry: any) => entry.at), [...entries.map((entry: any) => entry.at)].sort((a: number, b: number) => a - b));
});

// T296 S1: peakCores is the largest single-tick inclusive CPU delta divided by that tick's
// wall gap, guarded by Math.max(1, gap) — deliberately distinct from the whole-run cpuRatio.
test("S1 peakCores is the max per-tick CPU delta over the tick wall gap", async () => {
  let now = 0;
  const tickingClock = { now: () => (now += 10), sleep: async (_ms: number) => new Promise<void>((resolve) => setTimeout(resolve, 0)) };
  const snapshots = [
    { nodes: [node(1, 0, 0, 100)] }, // baseline: no prior, delta 0
    { nodes: [node(1, 0, 40, 100)] }, // one tick: 40 CPU / 10 ms = 4 cores
    { nodes: [node(1, 0, 40, 200)] }, // final: delta 0
  ];
  let i = 0;
  const result = await sampleCommand({ command: "true", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" },
    reader: { read: () => snapshots[Math.min(i++, snapshots.length - 1)]! }, clock: tickingClock });
  assert.equal(result.complete, true);
  assert.equal(result.cpuMs, 40);
  assert.equal(result.peakCores, 4, "40 CPU / 10 ms wall gap = 4 cores");
  assert.notEqual(result.peakCores, result.cpuRatio, "peakCores is a per-tick peak, not the whole-run ratio");
});

test("S1 peakCores is omitted on an incomplete sample, matching cpuMs", async () => {
  const snapshots = [
    { nodes: [node(1, 0, 10, 10)] },
    { nodes: [node(1, 0, 8, 10)] }, // regressed cumulative CPU -> incomplete
  ];
  const result = await sampleCommand({ command: "true", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" },
    reader: { read: () => snapshots.shift()! }, clock: clock([0, 10, 20]) });
  assert.equal(result.complete, false);
  assert.equal(result.cpuMs, undefined, "existing incomplete assertion, unchanged");
  assert.equal(result.peakCores, undefined, "peakCores lives in the same complete-only spread as cpuMs");
});

// T296 S2: sampleProcessTree polls an already-live root; it takes no command/cwd/env and never
// spawns (asserted by construction — those keys are not part of the options object at all).
test("S2 sampleProcessTree polls a supplied root with no spawn and reports the five-field shape", async () => {
  const { sampleProcessTree } = await import("../../src/runner/sample.ts");
  const snapshots = [
    { nodes: [node(1, 0, 0, 100)] },
    { nodes: [node(1, 0, 40, 100)] },
    { nodes: [node(1, 0, 40, 200)] },
  ];
  let index = 0;
  let resolveUntil!: () => void;
  const until = new Promise<void>((resolve) => { resolveUntil = resolve; });
  let reads = 0;
  const reader = { read: () => {
    const snapshot = snapshots[Math.min(index++, snapshots.length - 1)]!;
    if (++reads >= 2) resolveUntil();
    return snapshot;
  } };
  let now = 0;
  const fakeClock = { now: () => (now += 10), sleep: async (_ms: number) => Promise.resolve() };
  const onTickValues: Array<{ wallMs: number; cpuMs: number; peakCores: number; peakRssBytes: number }> = [];
  const result = await sampleProcessTree({
    root: { pid: 1, start: "1" }, reader, clock: fakeClock, until, intervalMs: 1,
    onTick: (partial: { wallMs: number; cpuMs: number; peakCores: number; peakRssBytes: number }) => { onTickValues.push(partial); },
  });
  assert.deepEqual(Object.keys(result).sort(), ["complete", "cpuMs", "peakCores", "peakRssBytes", "wallMs"]);
  assert.equal(result.complete, true);
  assert.equal(result.cpuMs, 40);
  assert.equal(result.peakRssBytes, 200);
  assert.equal(result.peakCores, 4);
  assert.ok(onTickValues.length >= 1, "onTick is called at least once per tick");
  assert.equal(onTickValues.at(-1)!.cpuMs, result.cpuMs, "the last onTick carries the final running total");
  assert.ok(onTickValues.every((value, at) => at === 0 || value.cpuMs >= onTickValues[at - 1]!.cpuMs), "onTick totals are cumulative");
});

test("S2 sampleProcessTree reports an incomplete result when the reader errors", async () => {
  const { sampleProcessTree } = await import("../../src/runner/sample.ts");
  let resolveUntil!: () => void;
  const until = new Promise<void>((resolve) => { resolveUntil = resolve; });
  const reader = { read: () => { resolveUntil(); return { error: "unreadable" }; } };
  const fakeClock = { now: () => 0, sleep: async (_ms: number) => Promise.resolve() };
  const result = await sampleProcessTree({ root: { pid: 1, start: "1" }, reader, clock: fakeClock, until });
  assert.equal(result.complete, false);
  assert.equal(result.cpuMs, undefined);
  assert.equal(result.peakCores, undefined);
});
