import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openStore } from "../../src/store/sqlite.ts";
import { migrations } from "../../src/store/migrations.ts";
import type { UxAnnotationInput, UxAnnotationRow, UxAnnotationState } from "../../src/store/store.ts";
import { tempDir } from "../helpers/tmp.ts";

function dbPath(): string { return join(tempDir("maestro-ux-annotations-"), "db.sqlite"); }

function row(over: Partial<UxAnnotationRow> = {}): UxAnnotationRow {
  const base: UxAnnotationRow = {
    id: "a_abcdef",
    client_id: "client-1",
    checkout: "/tmp/checkout",
    slug: "test-slug",
    seq: 1,
    state: "queued",
    payload: '{"text": "test"}',
    reply: null,
    created_at: 1000,
    delivered_at: null,
    addressed_at: null,
    reminded_at: null,
    updated_at: 1000,
    done: false,
    done_by: null,
  };
  return { ...base, ...over };
}

test("insert assigns seq 1,2,3 per checkout and independently across checkouts", () => {
  const store = openStore(dbPath());
  const now = 1000;

  // First checkout
  const r1 = store.uxAnnotations.insert({ ...row({ id: "a_1", checkout: "co1", client_id: "c1" }), created_at: now, updated_at: now });
  assert.equal(r1.seq, 1);
  assert.equal(r1.checkout, "co1");

  const r2 = store.uxAnnotations.insert({ ...row({ id: "a_2", checkout: "co1", client_id: "c2" }), created_at: now + 1, updated_at: now + 1 });
  assert.equal(r2.seq, 2);

  const r3 = store.uxAnnotations.insert({ ...row({ id: "a_3", checkout: "co1", client_id: "c3" }), created_at: now + 2, updated_at: now + 2 });
  assert.equal(r3.seq, 3);

  // Second checkout starts at seq 1 again (different client_id)
  const r4 = store.uxAnnotations.insert({ ...row({ id: "a_4", checkout: "co2", client_id: "c4" }), created_at: now, updated_at: now });
  assert.equal(r4.seq, 1);
  assert.equal(r4.checkout, "co2");

  store.close();
});

test("insert with an existing client_id returns the original row unchanged", () => {
  const store = openStore(dbPath());
  const now = 1000;

  const r1 = store.uxAnnotations.insert({ ...row({ id: "a_1", client_id: "c1" }), created_at: now, updated_at: now });
  assert.equal(r1.seq, 1);

  // Second insert with same client_id should return the same row
  const r2 = store.uxAnnotations.insert({ ...row({ id: "a_2", client_id: "c1" }), created_at: now + 1, updated_at: now + 1 });
  assert.equal(r2.id, "a_1");
  assert.equal(r2.seq, 1);
  assert.equal(r2.client_id, "c1");
  assert.equal(r2.created_at, now); // Original timestamp preserved

  store.close();
});

test("list orders by seq and filters by slug, states, updatedAfter", () => {
  const store = openStore(dbPath());
  const now = 1000;

  // Create annotations for different checkouts, slugs, and states
  store.uxAnnotations.insert({ ...row({ id: "a_1", checkout: "co1", slug: "slug1", client_id: "c1", state: "queued", seq: 0 }), created_at: now, updated_at: now });
  store.uxAnnotations.insert({ ...row({ id: "a_2", checkout: "co1", slug: "slug1", client_id: "c2", state: "delivered", seq: 0 }), created_at: now + 1, updated_at: now + 1 });
  store.uxAnnotations.insert({ ...row({ id: "a_3", checkout: "co1", slug: "slug2", client_id: "c3", state: "queued", seq: 0 }), created_at: now + 2, updated_at: now + 2 });
  store.uxAnnotations.insert({ ...row({ id: "a_4", checkout: "co1", slug: "slug1", client_id: "c4", state: "addressed", seq: 0 }), created_at: now + 3, updated_at: now + 3 });
  store.uxAnnotations.insert({ ...row({ id: "a_5", checkout: "co2", slug: "slug1", client_id: "c5", state: "queued", seq: 0 }), created_at: now + 4, updated_at: now + 4 });

  // List all for co1
  const all = store.uxAnnotations.list({ checkout: "co1" });
  assert.equal(all.length, 4);
  assert.deepEqual(all.map((r) => r.seq), [1, 2, 3, 4]);

  // Filter by slug
  const slug1 = store.uxAnnotations.list({ checkout: "co1", slug: "slug1" });
  assert.equal(slug1.length, 3);
  assert.deepEqual(slug1.map((r) => r.seq), [1, 2, 4]);

  // Filter by states
  const queued = store.uxAnnotations.list({ checkout: "co1", states: ["queued"] });
  assert.equal(queued.length, 2);
  assert.deepEqual(queued.map((r) => r.seq), [1, 3]);

  // Filter by updatedAfter (rows with updated_at > now + 1 are seq 3, 4)
  const updated = store.uxAnnotations.list({ checkout: "co1", updatedAfter: now + 1 });
  assert.equal(updated.length, 2);
  assert.deepEqual(updated.map((r) => r.seq), [3, 4]);

  store.close();
});

test("cas moves queued→delivered once; a second cas from queued returns false", () => {
  const store = openStore(dbPath());
  const now = 1000;

  const r = store.uxAnnotations.insert({ ...row({ id: "a_1", checkout: "co1", client_id: "c1" }), created_at: now, updated_at: now });
  assert.equal(r.state, "queued");

  // First CAS should succeed
  const ok1 = store.uxAnnotations.cas(r.id, ["queued"], { state: "delivered", delivered_at: now + 10, updated_at: now + 10 });
  assert.equal(ok1, true);

  const after1 = store.uxAnnotations.get(r.id);
  assert.equal(after1?.state, "delivered");

  // Second CAS from queued should fail (now in delivered)
  const ok2 = store.uxAnnotations.cas(r.id, ["queued"], { state: "delivered", delivered_at: now + 20, updated_at: now + 20 });
  assert.equal(ok2, false);

  // But CAS from delivered should succeed
  const ok3 = store.uxAnnotations.cas(r.id, ["delivered"], { state: "addressed", addressed_at: now + 30, updated_at: now + 30 });
  assert.equal(ok3, true);

  store.close();
});

test("insert persists and returns done/done_by", () => {
  const store = openStore(dbPath());
  const now = 1000;

  const r = store.uxAnnotations.insert({ ...row({ id: "a_1", checkout: "co1", client_id: "c1", done: true, done_by: "user" }), created_at: now, updated_at: now });
  assert.equal(r.done, true);
  assert.equal(r.done_by, "user");

  const fetched = store.uxAnnotations.get(r.id);
  assert.equal(fetched?.done, true);
  assert.equal(fetched?.done_by, "user");

  store.close();
});

test("insert with a literal omitting done/done_by defaults to done:false, done_by:null", () => {
  const store = openStore(dbPath());
  const now = 1000;

  // Exercises UxAnnotationInput's optional done/done_by fields: this literal
  // deliberately omits both.
  const input: UxAnnotationInput = {
    id: "a_1", client_id: "c1", checkout: "co1", slug: "test-slug",
    state: "queued", payload: '{"text": "test"}', reply: null,
    created_at: now, delivered_at: null, addressed_at: null, reminded_at: null, updated_at: now,
  };
  const r = store.uxAnnotations.insert(input);
  assert.equal(r.done, false);
  assert.equal(r.done_by, null);

  const fetched = store.uxAnnotations.get(r.id);
  assert.equal(fetched?.done, false);
  assert.equal(fetched?.done_by, null);

  store.close();
});

test("cas flips done/done_by independent of the current transport state, leaving state/reply/addressed_at untouched", () => {
  const store = openStore(dbPath());
  const now = 1000;

  const r = store.uxAnnotations.insert({ ...row({ id: "a_1", checkout: "co1", client_id: "c1" }), created_at: now, updated_at: now });
  assert.equal(r.state, "queued");

  const ok = store.uxAnnotations.cas(r.id, ["queued", "delivered", "addressed"], { done: true, done_by: "user", updated_at: now + 10 });
  assert.equal(ok, true);

  const after = store.uxAnnotations.get(r.id);
  assert.equal(after?.done, true);
  assert.equal(after?.done_by, "user");
  assert.equal(after?.state, "queued");
  assert.equal(after?.reply, null);
  assert.equal(after?.addressed_at, null);

  store.close();
});

test("stampReminded stamps only queued rows with null reminded_at and returns 2 then 0", () => {
  const store = openStore(dbPath());
  const now = 1000;

  // Create multiple rows with different states
  store.uxAnnotations.insert({ ...row({ id: "a_1", checkout: "co1", client_id: "c1", state: "queued", reminded_at: null, seq: 0 }), created_at: now, updated_at: now });
  store.uxAnnotations.insert({ ...row({ id: "a_2", checkout: "co1", client_id: "c2", state: "queued", reminded_at: null, seq: 0 }), created_at: now + 1, updated_at: now + 1 });
  store.uxAnnotations.insert({ ...row({ id: "a_3", checkout: "co1", client_id: "c3", state: "delivered", reminded_at: null, seq: 0 }), created_at: now + 2, updated_at: now + 2 });
  store.uxAnnotations.insert({ ...row({ id: "a_4", checkout: "co1", client_id: "c4", state: "queued", reminded_at: 500, seq: 0 }), created_at: now + 3, updated_at: now + 3 });

  // First stamp should affect 2 rows (queued with null reminded_at)
  const count1 = store.uxAnnotations.stampReminded("co1", now + 100);
  assert.equal(count1, 2);

  // Second stamp should affect 0 rows (none left with null reminded_at in queued state)
  const count2 = store.uxAnnotations.stampReminded("co1", now + 200);
  assert.equal(count2, 0);

  store.close();
});

test("ux-annotations-done migration follows ux-annotations and earlier ids are unchanged", () => {

  const store = openStore(dbPath());
  const applied = store.unknownMigrations;
  // The store should have applied all migrations including the new one
  assert.deepEqual(applied, []);

  // Verify the migration is present in the list
  const ids = migrations.map((m) => m.id);
  const doneIndex = ids.indexOf("2026-10-28-ux-annotations-done");
  assert.notEqual(doneIndex, -1);
  assert.equal(ids[doneIndex - 1], "2026-10-26-inbox-controller-scope");
  const index = ids.indexOf("2026-10-21-ux-annotations");
  assert.notEqual(index, -1);
  assert.ok(ids.indexOf("2026-10-28-ux-annotations-done") > index);

  // Verify earlier ids are unchanged
  assert.deepEqual(ids.slice(0, index + 1), [
    "2026-10-16-initial",
    "2026-10-16-attempts-nullable-launched-at",
    "2026-10-16-panes",
    "2026-10-16-panes-unique-claim",
    "2026-10-16-inbox",
    "2026-10-16-runs-worktree",
    "2026-10-16-port-assignments",
    "2026-10-16-task-trees",
    "2026-10-20-runs-tier-reason",
    "2026-10-21-attempts-tree",
    "2026-10-21-merge-queue",
    "2026-10-21-deliveries-reminded",
    "2026-10-21-ux-annotations",
  ]);

  store.close();
});
