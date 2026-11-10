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
