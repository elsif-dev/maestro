import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PORT_RANGE } from "../../src/config/schema.ts";
import { makeProject } from "../helpers/project.ts";

// Live worktree servers (`maestro serve` from start_work, service ports) take ports from the
// default range, and a test's temporary store cannot see them, so a test that shared that range
// could probe a port free and then lose it to a live server before binding (#142).
test("tests take ports from a range disjoint from the default range live servers use", () => {
  const p = makeProject();
  try {
    const [lo, hi] = p.ctx().cfg.ports.range;
    const [defaultLo, defaultHi] = DEFAULT_PORT_RANGE;
    assert.ok(hi < defaultLo || lo > defaultHi, `test range ${lo}-${hi} overlaps the default ${defaultLo}-${defaultHi}`);
    // Subprocesses (the CLI, MCP server) load their own config from the fixture env, so it must carry the range too.
    assert.equal(p.ctx().env.MAESTRO_PORTS_RANGE, `${lo}-${hi}`);
  } finally { p.store.close(); }
});
