import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { InboxError, mintToken, resolveToken } from "../../src/inbox/tokens.ts";

type Row = { hash: string; run_id: string; scopes: string[]; issued_at: number; revoked_at?: number };
function fakeStore() {
  const rows = new Map<string, Row>();
  return {
    rows,
    insertToken(t: Row) { rows.set(t.hash, t); },
    findToken(hash: string) { return rows.get(hash); },
    revokeTokens(runId: string, at: number) {
      for (const row of rows.values()) if (row.run_id === runId) row.revoked_at = at;
    },
  };
}

test("mintToken stores only the hash with worker scopes", () => {
  const store = fakeStore();
  const token = mintToken(store, "run-1", 123);
  assert.match(token, /^[0-9a-f]{64}$/);
  const hash = createHash("sha256").update(token).digest("hex");
  assert.deepEqual(store.rows.get(hash), { hash, run_id: "run-1", scopes: ["ask", "inbox", "send:controller"], issued_at: 123 });
  assert.equal([...store.rows.values()].some((row) => JSON.stringify(row).includes(token)), false);
  assert.deepEqual(resolveToken(store, token), { runId: "run-1", scopes: ["ask", "inbox", "send:controller"] });
});

test("resolveToken rejects missing, unknown and revoked tokens identically", () => {
  const store = fakeStore();
  const token = mintToken(store, "run-1", 123);
  store.revokeTokens("run-1", 124);
  for (const value of [undefined, "unknown", token]) {
    assert.throws(() => resolveToken(store, value), (error: unknown) => error instanceof InboxError && error.message === "inbox: invalid or revoked token");
  }
});
