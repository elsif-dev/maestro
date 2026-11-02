#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.ts";
import { openStore } from "../src/store/sqlite.ts";
import { AnnotationInput, address, enqueue, setDone, type Annotation } from "../src/ux/annotations.ts";

export const SLUG = "annotator-list-markers";
const FIXTURE_URL = "/ux/annotator-list-markers/list-markers.html";
const OTHER_URL = "/ux/annotator-list-markers/other.html";

const SEED_NAMES = ["s1", "s2", "s3", "s4", "s5"] as const;

/** Stable per-checkout client ids, so two worktrees seeding the shared DB never collide. */
export function seedClientId(checkout: string, name: string): string {
  return `t111-seed-${name}-${createHash("sha256").update(`${checkout}:${name}`).digest("hex").slice(0, 12)}`;
}

function elementInput(over: { client_id: string; url: string; selector: string; title: string; text: string }) {
  return AnnotationInput.parse({
    client_id: over.client_id,
    slug: SLUG,
    kind: "element",
    url: over.url,
    title: over.title,
    viewport: { w: 1120, h: 800, dpr: 1, scrollX: 0, scrollY: 0 },
    target: { selector: over.selector, snippet: over.title, box: { x: 40, y: 56, w: 300, h: 40 } },
    text: over.text,
  });
}

function regionInput(over: { client_id: string; url: string; selector: string; title: string; text: string }) {
  return AnnotationInput.parse({
    client_id: over.client_id,
    slug: SLUG,
    kind: "region",
    url: over.url,
    title: over.title,
    viewport: { w: 1120, h: 800, dpr: 1, scrollX: 0, scrollY: 0 },
    target: { box: { x: 40, y: 200, w: 400, h: 120 }, elements: [{ selector: over.selector, snippet: over.title }] },
    text: over.text,
  });
}

/**
 * Idempotently deletes and re-inserts the five S1-S5 fixture annotations for
 * `checkout`+slug `annotator-list-markers` in the sqlite db at `dbPath`,
 * deriving client ids from `checkout` so two worktrees seeding the same
 * shared DB never collide. A rerun always drops the five rows by their
 * derived client ids first, so a tampered or stale payload never survives a
 * reseed; rows belonging to any other client id are never touched.
 */
export function seed(o: { dbPath: string; root: string; checkout: string; now: number; log?: (line: string) => void }): void {
  const log = o.log ?? (() => {});
  const ids = Object.fromEntries(SEED_NAMES.map((name) => [name, seedClientId(o.checkout, name)])) as Record<typeof SEED_NAMES[number], string>;

  // Ensure the schema (ux_annotations table, migrations) exists before the raw delete below.
  openStore(o.dbPath).close();

  const raw = new DatabaseSync(o.dbPath);
  try {
    raw.prepare(
      `DELETE FROM ux_annotations WHERE checkout = ? AND slug = ? AND client_id IN (${Object.values(ids).map(() => "?").join(",")})`,
    ).run(o.checkout, SLUG, ...Object.values(ids));
  } finally {
    raw.close();
  }

  const store = openStore(o.dbPath);
  try {
    // enqueue()/insert() dedupe by client_id alone, ignoring checkout and slug, so a row from
    // another checkout or slug that happens to share one of our derived client ids (a hash
    // collision) must never be adopted here. Annotation doesn't carry `checkout`, so check the
    // underlying row.
    function ownRow(a: Annotation): Annotation {
      const row = store.uxAnnotations.get(a.id);
      if (!row || row.checkout !== o.checkout || row.slug !== SLUG) {
        throw new Error(`client_id collision: ${a.id} belongs to checkout ${row?.checkout} slug ${row?.slug}, not ${o.checkout}/${SLUG}`);
      }
      return a;
    }

    const s1 = ownRow(enqueue({
      store, root: o.root, checkout: o.checkout, now: o.now,
      input: elementInput({ client_id: ids.s1, url: FIXTURE_URL, selector: "h1", title: "Heading", text: "Can this heading wrap cleanly on narrow screens?" }),
    }));
    const s2 = ownRow(enqueue({
      store, root: o.root, checkout: o.checkout, now: o.now,
      input: elementInput({ client_id: ids.s2, url: FIXTURE_URL, selector: ".status", title: "Status badge", text: "Please recheck the status badge copy." }),
    }));
    const s3 = ownRow(enqueue({
      store, root: o.root, checkout: o.checkout, now: o.now,
      input: regionInput({ client_id: ids.s3, url: FIXTURE_URL, selector: ".metric-row", title: "Metric row", text: "Please make the completion metric easier to compare." }),
    }));
    const s4 = ownRow(enqueue({
      store, root: o.root, checkout: o.checkout, now: o.now,
      input: elementInput({ client_id: ids.s4, url: FIXTURE_URL, selector: "#does-not-exist", title: "Missing element", text: "The action buttons feel crowded here." }),
    }));
    const s5 = ownRow(enqueue({
      store, root: o.root, checkout: o.checkout, now: o.now,
      input: elementInput({ client_id: ids.s5, url: OTHER_URL, selector: "body", title: "Other page", text: "The active tab could use a clearer indicator." }),
    }));

    for (const row of [s1, s2, s3, s4, s5]) {
      store.uxAnnotations.cas(row.id, ["queued"], { state: "delivered", delivered_at: o.now, updated_at: o.now });
    }

    setDone({ store, checkout: o.checkout, id: s2.id, done: true, now: o.now });
    address({ store, checkout: o.checkout, id: s3.id, reply: "I'll increase the number contrast and add context.", now: o.now });

    log(`seeded S1-open (${s1.id})`);
    log(`seeded S2-done-manual (${s2.id})`);
    log(`seeded S3-addressed (${s3.id})`);
    log(`seeded S4-lost-anchor (${s4.id})`);
    log(`seeded S5-other-page (${s5.id})`);
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const root = realpathSync(execFileSync("git", ["-C", process.cwd(), "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim());
  // The proxy opens resolve(cfg.dir, "maestro.db") in src/cli/main.ts;
  // loadConfig points cfg.dir at the main checkout's shared .maestro,
  // even when root is a worktree.
  const dbPath = join(loadConfig(root).dir, "maestro.db");
  if (dbPath === ":memory:" || !existsSync(dbPath)) {
    throw new Error(`${dbPath}: no existing local maestro.db to seed; run from a checkout that has already been set up`);
  }
  seed({ dbPath, root, checkout: root, now: Date.now(), log: (line) => console.log(line) });
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
