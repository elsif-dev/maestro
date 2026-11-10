import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createLinuxReader } from "../../src/runner/sample-linux.ts";

test("F3 S12 proc smoke", async (t) => {
  if (!existsSync("/proc/self/stat")) { t.skip("/proc/self/stat is missing"); return; }
  const child = spawn("sh", ["-c", "sleep 0.1"]);
  const reader = createLinuxReader();
  const root = { pid: child.pid!, start: reader.identity(child.pid!)!.start };
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
  const result = reader.read(root);
  assert.ok("nodes" in result);
});

test("Linux reader keeps a previously seen live process after reparenting", () => {
  const rows = new Map<string, string>();
  const stat = (pid: number, ppid: number, start: number) => {
    const fields = Array.from({ length: 22 }, () => "0");
    fields[0] = "S"; fields[1] = String(ppid); fields[11] = "1"; fields[19] = String(start); fields[21] = "2";
    return `${pid} (fixture) ${fields.join(" ")}`;
  };
  rows.set("/proc/100/stat", stat(100, 0, 1000));
  rows.set("/proc/200/stat", stat(200, 100, 2000));
  const reader = createLinuxReader({ pageSize: 4096, ticksPerSecond: 100, readDir: () => ["100", "200"], readText: (path) => {
    const value = rows.get(path);
    if (value === undefined) throw new Error("missing fixture");
    return value;
  } });
  const root = { pid: 100, start: "1000" };
  const first = reader.read(root);
  assert.deepEqual("error" in first ? [] : first.nodes.map((n) => n.identity.pid), [100, 200]);
  rows.set("/proc/200/stat", stat(200, 1, 2000));
  const second = reader.read(root, [root, { pid: 200, start: "2000" }]);
  assert.deepEqual("error" in second ? [] : second.nodes.map((n) => n.identity.pid), [100, 200]);
});
