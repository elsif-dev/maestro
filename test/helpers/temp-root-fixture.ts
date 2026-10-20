import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("temp root fixture", () => {
  const root = tmpdir();
  const leaf = mkdtempSync(join(root, "maestro-fixture-"));
  console.log(`TMP_PATHS ${JSON.stringify({ root, leaf })}`);
  assert.notEqual(process.env.MAESTRO_TEMP_FIXTURE_FAIL, "1");
});
