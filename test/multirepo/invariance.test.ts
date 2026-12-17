import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";

const MULTIREPO_IMPORT = /from\s+["'](?:\.\.\/)*multirepo\//;

function sourceFilesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(dir, entry.name));
}

// S15: a purely static check — src/config/load.ts, every file under src/store/, and
// src/tracker/select.ts must never import from src/multirepo/. This must pass from the moment
// this test is written, since src/multirepo/ does not exist yet for anything to import.
test("S15 single-repo code paths never import from src/multirepo/", () => {
  const root = join(import.meta.dirname, "..", "..");
  const files = [
    join(root, "src", "config", "load.ts"),
    ...sourceFilesUnder(join(root, "src", "store")),
    join(root, "src", "tracker", "select.ts"),
  ];
  assert.ok(files.length >= 3);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.equal(MULTIREPO_IMPORT.test(text), false, `${file} must not import from src/multirepo/`);
  }
});

// S16: after commit() writes a link file for the fixture's `api` service, loadConfig, the
// store-path join, and trackerFor run against that checkout and produce the exact same result
// as before commit() ran — the link file's mere existence must change nothing for these paths.
test("S16 loadConfig/store-path/trackerFor are unchanged by commit()'s link file", async () => {
  const fixture = makeWorkspaceFixture();
  const { loadConfig } = await import("../../src/config/load.ts");
  const { findMainCheckout } = await import("../../src/config/checkout.ts");
  const { trackerFor } = await import("../../src/tracker/select.ts");

  const env = { PATH: process.env.PATH ?? "", HOME: fixture.root, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

  function snapshot(): unknown {
    const cfg = loadConfig(fixture.services.api, env);
    const storePath = join(findMainCheckout(fixture.services.api), ".maestro", "maestro.db");
    let tracker: string;
    try { trackerFor(cfg, { env }); tracker = "ok"; } catch (error) { tracker = error instanceof Error ? error.message : String(error); }
    return { cfg, storePath, tracker };
  }

  const before = snapshot();

  const { commit } = await import("../../src/multirepo/commit.ts");
  commit(fixture.workspace, {
    services: [{ path: "services/api", include: true }],
    docsHome: join(fixture.workspace, "docs"),
  }, env);

  const after = snapshot();
  assert.deepEqual(after, before);
});
