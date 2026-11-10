import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sampleCommand } from "../../src/runner/sample.ts";

const node = (pid: number, ppid: number, cpu: number, rssBytes: number, start = String(pid), cutime = 0) => ({
  identity: { pid, start }, ppid, utime: cpu, stime: 0, cutime, cstime: 0, rssBytes,
});
const clock = (times: number[]) => { let i = 0; return { now: () => times[Math.min(i++, times.length - 1)]!, sleep: async () => {} }; };

test("F3 S2 summed live RSS", async () => {
  const snapshots = [
    { nodes: [node(1, 0, 0, 100), node(2, 1, 0, 700), node(3, 1, 0, 200)] },
    { nodes: [node(1, 0, 0, 100), node(2, 1, 0, 300), node(3, 1, 0, 500)] },
  ];
  const artifact = await sampleCommand({ command: "true", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" }, reader: { read: () => snapshots.shift()! }, clock: clock([10, 20, 20]) });
  assert.equal(artifact.peakRssBytes, 1000);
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

test("F3 S3 darwin ps snapshot", async () => {
  const { createDarwinReader } = await import("../../src/runner/sample-darwin.ts");
  const output = "  PID  PPID TIME STIME RSS\n  10     1 00:00.05 2026-11-10 100\n  11    10 00:00.02 2026-11-10 200\n";
  const reader = createDarwinReader({ run: () => ({ stdout: output, status: 0 }) });
  assert.deepEqual(reader.read({ pid: 10, start: "2026-11-10" }).nodes.map((n: { identity: { pid: number } }) => n.identity.pid), [10, 11]);
});

test("F3 S4 incomplete reads and failed command", async () => {
  const { sampleCommand } = await import("../../src/runner/sample.ts");
  const result = await sampleCommand({ command: "exit 7", cwd: "/tmp", env: {}, root: { pid: 1, start: "1" },
    reader: { read: () => ({ error: "unreadable" }) }, clock: clock([0, 1]) });
  assert.equal(result.complete, false);
  assert.equal(result.cpuMs, undefined);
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
