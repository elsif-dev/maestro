import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { openStore } from "../../src/store/sqlite.ts";
import { AnnotationInput, address, enqueue, takeQueued, listAnnotations, changedSince, pendingCount, setDone } from "../../src/ux/annotations.ts";
import { UxError } from "../../src/ux/paths.ts";
import { init } from "../../src/ux/init.ts";
import { tempDir } from "../helpers/tmp.ts";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function temp(prefix: string): string { const d = tempDir(prefix); dirs.push(d); return d; }
function input(over: Record<string, unknown> = {}) {
  return { client_id: "client-1", slug: "review", kind: "element", url: "/page", title: "Page", viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 }, target: { selector: "#thing", snippet: "Thing", box: { x: 1, y: 2, w: 3, h: 4 } }, text: "Please adjust this", ...over };
}
function setup() { return { root: temp("maestro-ux-root-"), store: openStore(":memory:") }; }

test("enqueue deduplicates client_id in the annotation store", () => {
  const { root, store } = setup();
  init(root, "review", { sourceSha: "test" });
  const first = enqueue({ store, root, checkout: "/checkout", input: AnnotationInput.parse(input()), now: 1000 });
  const again = enqueue({ store, root, checkout: "/checkout", input: AnnotationInput.parse(input()), now: 2000 });
  assert.equal(first.id, again.id);
  assert.equal(first.seq, again.seq);
  assert.equal(listAnnotations({ store, checkout: "/checkout", slug: "review" }).length, 1);
  assert.equal(existsSync(join(root, ".maestro/docs/ux/review/feedback.jsonl")), false);
  store.close();
});

test("takeQueued delivers in seq order once", () => {
  const { root, store } = setup();
  enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input()), now: 1 });
  enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input({ client_id: "client-2" })), now: 2 });
  assert.deepEqual(takeQueued({ store, checkout: "co", now: 3 }).map((a) => [a.seq, a.state]), [[1, "delivered"], [2, "delivered"]]);
  assert.deepEqual(takeQueued({ store, checkout: "co", now: 4 }), []);
  store.close();
});

test("address overwrites replies and rejects unknown ids or oversized replies", () => {
  const { root, store } = setup();
  const a = enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input()), now: 1 });
  assert.equal(address({ store, checkout: "co", id: a.id, reply: "first", now: 2 }).state, "addressed");
  assert.equal(address({ store, checkout: "co", id: a.id, reply: "second", now: 3 }).reply, "second");
  assert.throws(() => address({ store, checkout: "co", id: "missing", reply: "x", now: 3 }), UxError);
  assert.throws(() => address({ store, checkout: "co", id: a.id, reply: "x".repeat(4097), now: 4 }), UxError);
  store.close();
});

test("address sets done:true, done_by:'agent' on the first addressing and on re-addressing", () => {
  const { root, store } = setup();
  const a = enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input()), now: 1 });

  const first = address({ store, checkout: "co", id: a.id, reply: "first", now: 2 });
  assert.equal(first.done, true);
  assert.equal(first.done_by, "agent");

  const second = address({ store, checkout: "co", id: a.id, reply: "second", now: 3 });
  assert.equal(second.done, true);
  assert.equal(second.done_by, "agent");

  store.close();
});

test("setDone marks a row done manually, leaving reply/state/addressed_at untouched, then reopens it", () => {
  const { root, store } = setup();
  const a = enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input()), now: 1 });
  assert.equal(a.state, "queued");

  const done = setDone({ store, checkout: "co", id: a.id, done: true, now: 2 });
  assert.equal(done.done, true);
  assert.equal(done.done_by, "user");
  assert.equal(done.reply, null);
  assert.equal(done.state, "queued");

  const reopened = setDone({ store, checkout: "co", id: a.id, done: false, now: 3 });
  assert.equal(reopened.done, false);
  assert.equal(reopened.done_by, null);
  assert.equal(reopened.reply, null);
  assert.equal(reopened.state, "queued");

  store.close();
});

test("setDone reopening an agent-addressed row preserves its reply, addressed state, and addressed_at", () => {
  const { root, store } = setup();
  const a = enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input()), now: 1 });
  address({ store, checkout: "co", id: a.id, reply: "agent reply", now: 2 });
  const addressedRow = store.uxAnnotations.get(a.id);
  assert.equal(addressedRow?.addressed_at, 2);

  const reopened = setDone({ store, checkout: "co", id: a.id, done: false, now: 3 });
  assert.equal(reopened.done, false);
  assert.equal(reopened.done_by, null);
  assert.equal(reopened.reply, "agent reply");
  assert.equal(reopened.state, "addressed");

  const reopenedRow = store.uxAnnotations.get(a.id);
  assert.equal(reopenedRow?.addressed_at, addressedRow?.addressed_at);

  store.close();
});

test("setDone throws UxError for an unknown id or a checkout mismatch", () => {
  const { root, store } = setup();
  const a = enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input()), now: 1 });

  assert.throws(() => setDone({ store, checkout: "co", id: "missing", done: true, now: 2 }), UxError);
  assert.throws(() => setDone({ store, checkout: "other-co", id: a.id, done: true, now: 2 }), UxError);

  store.close();
});

test("AnnotationInput validates payload limits", () => {
  assert.equal(AnnotationInput.safeParse({ ...input(), text: undefined }).success, false);
  assert.equal(AnnotationInput.safeParse(input({ text: "x".repeat(8001) })).success, false);
  assert.equal(AnnotationInput.safeParse(input({ target: { ...input().target as object, snippet: "x".repeat(201) } })).success, false);
  assert.equal(AnnotationInput.safeParse(input({ kind: "region", target: { box: { x: 0, y: 0, w: 1, h: 1 }, elements: Array.from({ length: 11 }, () => ({ selector: "x", snippet: "y" })) } })).success, false);
});

test("changedSince's inclusive option includes a row updated exactly at the cursor", () => {
  const { root, store } = setup();
  const a = enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input()), now: 5 });
  assert.equal(changedSince({ store, checkout: "co", after: 5 }).length, 0);
  assert.equal(changedSince({ store, checkout: "co", after: 5, inclusive: true }).length, 1);
  void a;
  store.close();
});

test("listing, changedSince, and pendingCount expose state changes", () => {
  const { root, store } = setup();
  const a = enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input()), now: 1 });
  enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input({ client_id: "client-2", url: "/other" })), now: 2 });
  assert.equal(listAnnotations({ store, checkout: "co", slug: "review", url: "/page" }).length, 1);
  assert.equal(changedSince({ store, checkout: "co", after: 1 }).length, 1);
  assert.equal(pendingCount({ store, checkout: "co", now: 3 }), 2);
  assert.equal(pendingCount({ store, checkout: "co", now: 4 }), 0);
  enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input({ client_id: "client-3" })), now: 5 });
  assert.equal(pendingCount({ store, checkout: "co", now: 6 }), 1);
  void a;
  store.close();
});
