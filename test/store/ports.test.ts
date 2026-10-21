import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../../src/store/sqlite.ts";
import { LEGACY_ORDER, migrations } from "../../src/store/migrations.ts";
import { PortConflictError } from "../../src/store/store.ts";

function dbPath(): string { return join(mkdtempSync(join(tmpdir(), "maestro-ports-")), "db.sqlite"); }

test("insert and list by branch", () => {
  const store = openStore(dbPath());
  store.ports.insert([{ branch: "feat/a", service: "web", port: 20100 }], 123);
  assert.deepEqual(store.ports.list("feat/a"), [{ branch: "feat/a", service: "web", port: 20100 }]);
  store.close();
});

test("list without branch returns all, ordered by port", () => {
  const store = openStore(dbPath());
  store.ports.insert([{ branch: "b", service: "api", port: 20200 }, { branch: "a", service: "web", port: 20100 }], 123);
  assert.deepEqual(store.ports.list().map((r) => r.port), [20100, 20200]);
  store.close();
});

test("duplicate port throws PortConflictError and inserts nothing", () => {
  const store = openStore(dbPath());
  store.ports.insert([{ branch: "a", service: "web", port: 20100 }], 123);
  assert.throws(() => store.ports.insert([
    { branch: "b", service: "web", port: 20101 }, { branch: "b", service: "api", port: 20100 },
  ], 124), PortConflictError);
  assert.deepEqual(store.ports.list().map((r) => r.port), [20100]);
  store.close();
});

test("insert is atomic when a conflict is caught inside an outer transaction", () => {
  const store = openStore(dbPath());
  store.ports.insert([{ branch: "existing", service: "web", port: 20100 }], 123);
  store.tx(() => {
    try {
      store.ports.insert([
        { branch: "new", service: "web", port: 20101 },
        { branch: "new", service: "api", port: 20100 },
      ], 124);
    } catch (e) {
      assert.ok(e instanceof PortConflictError);
      assert.equal(e.port, 20100);
    }
  });
  assert.deepEqual(store.ports.list().map((row) => row.branch), ["existing"]);
  store.close();
});

test("release removes only that branch", () => {
  const store = openStore(dbPath());
  store.ports.insert([{ branch: "a", service: "web", port: 20100 }, { branch: "b", service: "web", port: 20110 }], 123);
  store.ports.release("a");
  assert.deepEqual(store.ports.list().map((r) => r.branch), ["b"]);
  store.close();
});

test("migration applies to an existing db", () => {
  const path = dbPath();
  const db = new DatabaseSync(path);
  for (const migration of migrations.slice(0, LEGACY_ORDER.length)) db.exec(migration.sql);
  db.exec(`PRAGMA user_version = ${LEGACY_ORDER.length}`);
  db.close();
  const store = openStore(path);
  assert.deepEqual(store.ports.list(), []);
  store.close();
});
