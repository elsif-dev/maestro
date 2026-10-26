import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readBuildStamp, staleBuildCheck, STALE_MCP_MESSAGE } from "../src/build-stamp.ts";
import { execFileSync } from "node:child_process";
import { tempDir } from "./helpers/tmp.ts";

test("build stamp captures its starting id and detects changes or later removal", () => {
  let value: string | undefined = JSON.stringify({ id: "one" });
  const read = () => { if (value === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" }); return value; };
  const stale = staleBuildCheck({ read, path: "unused" });
  assert.equal(stale(), undefined);
  value = JSON.stringify({ id: "two" });
  assert.equal(stale(), STALE_MCP_MESSAGE);
  value = undefined;
  assert.equal(stale(), STALE_MCP_MESSAGE);
});

test("missing stamp at startup disables stale checks", () => {
  const stale = staleBuildCheck({ read: () => { throw new Error("missing"); }, path: "unused" });
  assert.equal(stale(), undefined);
});

test("build stamp stale check returns its custom message", () => {
  let value = JSON.stringify({ id: "one" });
  const message = "Maestro was rebuilt during this watch; run pr_watch again.";
  const stale = staleBuildCheck({ read: () => value, path: "unused", message });
  value = JSON.stringify({ id: "two" });
  assert.equal(stale(), message);
});

test("build stamp script writes valid JSON to its output directory", (t) => {
  const dir = tempDir("maestro-stamp-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(process.execPath, ["scripts/build-stamp.ts", dir]);
  const stamp = JSON.parse(readFileSync(join(dir, "build-stamp.json"), "utf8")) as { id: string };
  assert.match(stamp.id, /^\d{4}-\d\d-\d\dT.*-[0-9a-f]+$/);
  assert.equal(readBuildStamp(undefined, join(dir, "build-stamp.json")), stamp.id);
});
