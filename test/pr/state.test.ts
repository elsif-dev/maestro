import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { readPr, writePr, worktreeOf, type PrState } from "../../src/pr/state.ts";
import type { Store } from "../../src/store/store.ts";
import { tempDir } from "../helpers/tmp.ts";
import { initRepo } from "../helpers/git.ts";

function stateStore(): Store {
  const values = new Map<string, string>();
  return { muxState: {
    get: (_kind, key) => values.get(key),
    set: (_kind, key, value) => { values.set(key, value); },
    delete: (_kind, key) => { values.delete(key); },
  } } as Store;
}

const pr: PrState = {
  number: 12, url: "https://github.com/o/r/pull/12", branch: "feat/x", base: "main",
  rounds: 1, reruns: { "test (ubuntu)": 1 },
};

test("readPr round-trips writePr", () => {
  const store = stateStore();
  writePr(store, "/worktree", pr);
  assert.deepEqual(readPr(store, "/worktree"), pr);
});

test("readPr tolerates bad JSON", () => {
  const store = stateStore();
  store.muxState.set("pr", "/worktree", "{");
  assert.equal(readPr(store, "/worktree"), undefined);
});

test("worktreeOf resolves git top level and reports non-checkouts", () => {
  const root = tempDir("maestro-pr-state-");
  initRepo(root);
  assert.equal(worktreeOf(root, process.env as Record<string, string>), root);
  assert.throws(() => worktreeOf(tmpdir(), process.env as Record<string, string>), /not in a git checkout/);
});
