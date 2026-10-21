import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { openStore } from "../../src/store/sqlite.ts";
import { AnnotationInput, address, enqueue, takeQueued, listAnnotations, changedSince, pendingCount } from "../../src/ux/annotations.ts";
import { UxError } from "../../src/ux/paths.ts";
import { pending } from "../../src/ux/feedback.ts";
import { init } from "../../src/ux/init.ts";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function temp(prefix: string): string { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; }
function input(over: Record<string, unknown> = {}) {
  return { client_id: "client-1", slug: "review", kind: "element", url: "/page", title: "Page", viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 }, target: { selector: "#thing", snippet: "Thing", box: { x: 1, y: 2, w: 3, h: 4 } }, text: "Please adjust this", ...over };
}
function setup() { return { root: temp("maestro-ux-root-"), store: openStore(":memory:") }; }

test("enqueue deduplicates client_id and appends one feedback entry readable by pending", () => {
  const { root, store } = setup();
  init(root, "review", { sourceSha: "test" });
  const first = enqueue({ store, root, checkout: "/checkout", input: AnnotationInput.parse(input()), now: 1000 });
  const again = enqueue({ store, root, checkout: "/checkout", input: AnnotationInput.parse(input()), now: 2000 });
  assert.equal(first.id, again.id);
  assert.equal(first.seq, again.seq);
  const result = pending(root, "review");
  assert.equal(result.entries.length, 1);
  assert.deepEqual(result.entries[0], { at: new Date(1000).toISOString(), page: "/page", text: "Please adjust this", selector: "#thing", snippet: "Thing", source: "live", annotation: first.id });
  store.close();
});

test("enqueue queues but logs when slug dir is missing or symlinked", () => {
  const { root, store } = setup();
  const logs: string[] = [];
  const input1 = AnnotationInput.parse(input());
  const one = enqueue({ store, root, checkout: "co", input: input1, now: 1, log: (line) => logs.push(line) });
  assert.equal(one.state, "queued");
  assert.equal(logs.length, 1);
  const outside = temp("maestro-ux-outside-");
  symlinkSync(outside, join(root, ".maestro"));
  const two = enqueue({ store, root, checkout: "co", input: AnnotationInput.parse(input({ client_id: "client-2" })), now: 2, log: (line) => logs.push(line) });
  assert.equal(two.state, "queued");
  assert.equal(logs.length, 2);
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

test("AnnotationInput validates payload limits", () => {
  assert.equal(AnnotationInput.safeParse({ ...input(), text: undefined }).success, false);
  assert.equal(AnnotationInput.safeParse(input({ text: "x".repeat(8001) })).success, false);
  assert.equal(AnnotationInput.safeParse(input({ target: { ...input().target as object, snippet: "x".repeat(201) } })).success, false);
  assert.equal(AnnotationInput.safeParse(input({ kind: "region", target: { box: { x: 0, y: 0, w: 1, h: 1 }, elements: Array.from({ length: 11 }, () => ({ selector: "x", snippet: "y" })) } })).success, false);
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
