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
