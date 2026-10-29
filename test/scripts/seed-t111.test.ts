import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { after, test } from "node:test";
import { openStore } from "../../src/store/sqlite.ts";
import { AnnotationInput, enqueue, listAnnotations } from "../../src/ux/annotations.ts";
import { seed, seedClientId, SLUG } from "../../scripts/seed-t111.ts";
import { tempDir } from "../helpers/tmp.ts";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function temp(prefix: string): string { const d = tempDir(prefix); dirs.push(d); return d; }
function setup() { return { root: temp("maestro-seed-t111-root-"), dbPath: join(temp("maestro-seed-t111-db-"), "maestro.db") }; }

function byText(rows: ReturnType<typeof listAnnotations>, text: string) {
  const row = rows.find((r) => r.text === text);
  if (!row) throw new Error(`no row with text ${text}`);
  return row;
}

test("seed twice leaves exactly the 5 seeded rows with the S1-S5 states/done flags", () => {
  const { root, dbPath } = setup();
  const checkout = "/checkout-a";

  seed({ dbPath, root, checkout, now: 1000 });
  seed({ dbPath, root, checkout, now: 2000 });

  const store = openStore(dbPath);
  const rows = listAnnotations({ store, checkout, slug: SLUG });
  assert.equal(rows.length, 5);

  const s1 = byText(rows, "Can this heading wrap cleanly on narrow screens?");
  assert.equal(s1.state, "delivered");
  assert.equal(s1.done, false);
  assert.equal(s1.done_by, null);

  const s2 = byText(rows, "Please recheck the status badge copy.");
  assert.equal(s2.state, "delivered");
  assert.equal(s2.done, true);
  assert.equal(s2.done_by, "user");
  assert.equal(s2.reply, null);

  const s3 = byText(rows, "Please make the completion metric easier to compare.");
  assert.equal(s3.state, "addressed");
  assert.equal(s3.done, true);
  assert.equal(s3.done_by, "agent");
  assert.equal(typeof s3.reply, "string");

  const s4 = byText(rows, "The action buttons feel crowded here.");
  assert.equal(s4.state, "delivered");
  assert.equal(s4.done, false);
  assert.equal(s4.done_by, null);
  assert.ok("selector" in s4.target && s4.target.selector === "#does-not-exist");

  const s5 = byText(rows, "The active tab could use a clearer indicator.");
  assert.notEqual(s5.url, s1.url);
  store.close();
});

test("seed never touches a pre-existing unrelated queued row for the same checkout+slug", () => {
  const { root, dbPath } = setup();
  const checkout = "/checkout-b";

  const setupStore = openStore(dbPath);
  const unrelated = enqueue({
    store: setupStore, root, checkout, now: 500,
    input: AnnotationInput.parse({
      client_id: "unrelated-client",
      slug: SLUG,
      kind: "element",
      url: "/ux/annotator-list-markers/list-markers.html",
      title: "Unrelated",
      viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
      target: { selector: ".unrelated", snippet: "Unrelated", box: { x: 0, y: 0, w: 1, h: 1 } },
      text: "A real reviewer's annotation, not part of the seed",
    }),
  });
  setupStore.close();

  seed({ dbPath, root, checkout, now: 1000 });
  seed({ dbPath, root, checkout, now: 2000 });

  const store = openStore(dbPath);
  const rows = listAnnotations({ store, checkout, slug: SLUG });
  assert.equal(rows.length, 6);
  const found = rows.find((r) => r.id === unrelated.id);
  assert.ok(found);
  assert.equal(found!.state, "queued");
  assert.equal(found!.done, false);
  assert.equal(found!.done_by, null);
  assert.equal(found!.text, "A real reviewer's annotation, not part of the seed");
  store.close();
});

test("seed for one checkout never disturbs another checkout's seeded rows, and ids differ per checkout", () => {
  const { root, dbPath } = setup();
  const checkoutA = "/checkout-a2";
  const checkoutB = "/checkout-b2";

  seed({ dbPath, root, checkout: checkoutA, now: 1000 });
  const storeBefore = openStore(dbPath);
  const beforeA = listAnnotations({ store: storeBefore, checkout: checkoutA, slug: SLUG });
  storeBefore.close();

  seed({ dbPath, root, checkout: checkoutB, now: 1500 });

  const store = openStore(dbPath);
  const afterA = listAnnotations({ store, checkout: checkoutA, slug: SLUG });
  const afterB = listAnnotations({ store, checkout: checkoutB, slug: SLUG });
  assert.deepEqual(afterA.map((r) => r.id).sort(), beforeA.map((r) => r.id).sort());
  assert.equal(afterA.length, 5);
  assert.equal(afterB.length, 5);
  assert.notEqual(seedClientId(checkoutA, "s1"), seedClientId(checkoutB, "s1"));
  store.close();
});

test("reseeding discards a tampered row's stale payload and restores the fixture, leaving unrelated rows untouched", () => {
  const { root, dbPath } = setup();
  const checkout = "/checkout-tamper";

  seed({ dbPath, root, checkout, now: 1000 });

  const setupStore = openStore(dbPath);
  const unrelated = enqueue({
    store: setupStore, root, checkout, now: 1100,
    input: AnnotationInput.parse({
      client_id: "unrelated-client-2",
      slug: SLUG,
      kind: "element",
      url: "/ux/annotator-list-markers/list-markers.html",
      title: "Unrelated",
      viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
      target: { selector: ".unrelated", snippet: "Unrelated", box: { x: 0, y: 0, w: 1, h: 1 } },
      text: "A real reviewer's annotation, not part of the seed",
    }),
  });
  setupStore.close();

  // Tamper S1's stored payload directly, as if a reviewer had edited the fixture row in place.
  const s1ClientId = seedClientId(checkout, "s1");
  const raw = new DatabaseSync(dbPath);
  const tamperedRow = raw.prepare("SELECT payload FROM ux_annotations WHERE client_id = ?").get(s1ClientId) as { payload: string };
  const tamperedPayload = { ...JSON.parse(tamperedRow.payload), text: "TAMPERED TEXT", url: "/tampered" };
  raw.prepare("UPDATE ux_annotations SET payload = ? WHERE client_id = ?").run(JSON.stringify(tamperedPayload), s1ClientId);
  raw.close();

  seed({ dbPath, root, checkout, now: 2000 });

  const store = openStore(dbPath);
  const rows = listAnnotations({ store, checkout, slug: SLUG });
  assert.equal(rows.length, 6);
  assert.ok(!rows.some((r) => r.text === "TAMPERED TEXT"));
  assert.ok(!rows.some((r) => r.url === "/tampered"));
  const restoredS1 = byText(rows, "Can this heading wrap cleanly on narrow screens?");
  assert.equal(restoredS1.url, "/ux/annotator-list-markers/list-markers.html");

  const found = rows.find((r) => r.id === unrelated.id);
  assert.ok(found);
  assert.equal(found!.text, "A real reviewer's annotation, not part of the seed");
  store.close();
});

test("a different-slug row sharing a seed client id survives reseeding (the delete is slug-scoped)", () => {
  const { root, dbPath } = setup();
  const checkout = "/checkout-slug-scope";

  const setupStore = openStore(dbPath);
  const otherSlugRow = setupStore.uxAnnotations.insert({
    id: "a_other-slug-row",
    client_id: seedClientId(checkout, "s1"),
    checkout,
    slug: "other-slug",
    state: "queued",
    payload: JSON.stringify({
      client_id: seedClientId(checkout, "s1"),
      slug: "other-slug",
      kind: "element",
      url: "/other-slug/page.html",
      title: "Other slug",
      viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
      target: { selector: ".other", snippet: "Other", box: { x: 0, y: 0, w: 1, h: 1 } },
      text: "A different feature's annotation that happens to share a seed client id",
    }),
    reply: null,
    created_at: 100,
    delivered_at: null,
    addressed_at: null,
    reminded_at: null,
    updated_at: 100,
  });
  setupStore.close();

  // s1's derived client id collides with the planted other-slug row above, so seed() refuses to
  // adopt it rather than silently mutating another feature's annotation; that refusal (not a
  // clean run) is what leaves the row untouched.
  assert.throws(() => seed({ dbPath, root, checkout, now: 1000 }), /client_id collision/);

  const store = openStore(dbPath);
  const survivor = store.uxAnnotations.get(otherSlugRow.id);
  assert.ok(survivor);
  assert.equal(survivor!.slug, "other-slug");
  assert.equal(survivor!.state, "queued");
  assert.equal(JSON.parse(survivor!.payload).text, "A different feature's annotation that happens to share a seed client id");
  store.close();
});

test("a same-slug row from a different checkout sharing a seed client id survives reseeding", () => {
  const { root, dbPath } = setup();
  const checkoutA = "/checkout-cross-a";
  const checkoutB = "/checkout-cross-b";

  const setupStore = openStore(dbPath);
  const otherCheckoutRow = setupStore.uxAnnotations.insert({
    id: "a_other-checkout-row",
    client_id: seedClientId(checkoutA, "s1"),
    checkout: checkoutB,
    slug: SLUG,
    state: "queued",
    payload: JSON.stringify({
      client_id: seedClientId(checkoutA, "s1"),
      slug: SLUG,
      kind: "element",
      url: "/ux/annotator-list-markers/list-markers.html",
      title: "Belongs to checkout B",
      viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
      target: { selector: ".other", snippet: "Other", box: { x: 0, y: 0, w: 1, h: 1 } },
      text: "Checkout B's real annotation that happens to share checkout A's derived client id",
    }),
    reply: null,
    created_at: 100,
    delivered_at: null,
    addressed_at: null,
    reminded_at: null,
    updated_at: 100,
  });
  setupStore.close();

  // s1's derived client id for checkout A collides with the planted checkout-B row above, so
  // seed() refuses to adopt it rather than silently mutating another checkout's annotation.
  assert.throws(() => seed({ dbPath, root, checkout: checkoutA, now: 1000 }), /client_id collision/);

  const store = openStore(dbPath);
  const survivor = store.uxAnnotations.get(otherCheckoutRow.id);
  assert.ok(survivor);
  assert.equal(survivor!.checkout, checkoutB);
  assert.equal(survivor!.state, "queued");
  assert.equal(JSON.parse(survivor!.payload).text, "Checkout B's real annotation that happens to share checkout A's derived client id");
  store.close();
});
