import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeSessionIdFor } from "../../src/session/claude-session.ts";
import { tempDir } from "../helpers/tmp.ts";

test("#225 the controller session id comes from the parent Claude's session record, else CLAUDE_CODE_SESSION_ID", () => {
  const dir = tempDir("maestro-claude-session-");
  mkdirSync(join(dir, "sessions"));
  writeFileSync(join(dir, "sessions", "77.json"), JSON.stringify({ pid: 77, sessionId: "from-file" }));
  writeFileSync(join(dir, "sessions", "78.json"), JSON.stringify({ pid: 99, sessionId: "wrong-pid" }));
  writeFileSync(join(dir, "sessions", "79.json"), "{not json");
  const env = { CLAUDE_CODE_SESSION_ID: "from-env" };
  assert.equal(claudeSessionIdFor(dir, 77, env), "from-file");
  assert.equal(claudeSessionIdFor(dir, 78, env), "from-env");
  assert.equal(claudeSessionIdFor(dir, 79, env), "from-env");
  assert.equal(claudeSessionIdFor(dir, 80, env), "from-env");
  assert.equal(claudeSessionIdFor(undefined, 77, env), "from-env");
  assert.equal(claudeSessionIdFor(dir, 80, {}), undefined);
  assert.equal(claudeSessionIdFor(dir, 80, { CLAUDE_CODE_SESSION_ID: "" }), undefined);
});
