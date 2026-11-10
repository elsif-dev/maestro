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

test("Linux reader marks unreadable root and previously seen stats incomplete", () => {
  const stat = (pid: number, ppid: number, start: number) => {
    const fields = Array.from({ length: 22 }, () => "0");
    fields[0] = "S"; fields[1] = String(ppid); fields[19] = String(start);
    return `${pid} (fixture) ${fields.join(" ")}`;
  };
  const rows = new Map([["/proc/100/stat", stat(100, 0, 1000)], ["/proc/200/stat", stat(200, 100, 2000)]]);
  const readText = (path: string) => {
    if (path === "/proc/100/stat" && failRoot) throw Object.assign(new Error("denied"), { code: "EACCES" });
    if (path === "/proc/200/stat" && failChild) return "not a proc stat";
    return rows.get(path)!;
  };
  let failRoot = false, failChild = false;
  const reader = createLinuxReader({ pageSize: 4096, ticksPerSecond: 100, readDir: () => ["100", "200"], readText });
  const root = { pid: 100, start: "1000" };
  failRoot = true;
  assert.ok("error" in reader.read(root));
  failRoot = false;
  failChild = true;
  assert.ok("error" in reader.read(root, [root, { pid: 200, start: "2000" }]));
});

test("Linux reader treats vanished processes, including the root, as exited", () => {
  const stat = (pid: number, ppid: number, start: number) => {
    const fields = Array.from({ length: 22 }, () => "0");
    fields[0] = "S"; fields[1] = String(ppid); fields[19] = String(start);
    return `${pid} (fixture) ${fields.join(" ")}`;
  };
  const rows = new Map([["/proc/100/stat", stat(100, 0, 1000)], ["/proc/200/stat", stat(200, 100, 2000)]]);
  const reader = createLinuxReader({ pageSize: 4096, ticksPerSecond: 100, readDir: () => ["100", "200"], readText: (path) => {
    const value = rows.get(path);
    if (value === undefined) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return value;
  } });
  const root = { pid: 100, start: "1000" };
  assert.ok("nodes" in reader.read(root));
  rows.delete("/proc/200/stat");
  const childGone = reader.read(root, [root, { pid: 200, start: "2000" }]);
  assert.ok("nodes" in childGone);
  rows.delete("/proc/100/stat");
  const rootGone = reader.read(root, [root]);
  assert.deepEqual("nodes" in rootGone ? rootGone.nodes : null, []);
});
