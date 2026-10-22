import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../../src/dispatch/launch.ts";
import { expandEnvFile } from "../../src/serve/expand.ts";
import { tempDir } from "../helpers/tmp.ts";

test("expands values from .env.worktree", () => {
  const root = tempDir("maestro-expand-");
  try {
    writeFileSync(join(root, ".env.worktree"), "WEB_PORT=20140\n");
    assert.equal(expandEnvFile("http://127.0.0.1:${WEB_PORT}/", root), "http://127.0.0.1:20140/");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("missing variables throw UsageError", () => {
  const root = tempDir("maestro-expand-");
  try {
    assert.throws(() => expandEnvFile("http://localhost:${WEB_PORT}/", root), (e: unknown) => e instanceof UsageError && e.message === "signoff_url names ${WEB_PORT}, which .env.worktree does not set");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
