import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../../src/store/sqlite.ts";
import { migrations } from "../../src/store/migrations.ts";
import type { Message, Run, TokenRow, Delivery } from "../../src/store/store.ts";
import { tempDir } from "../helpers/tmp.ts";

function tmpDb(): string { return join(tempDir("maestro-inbox-"), "db.sqlite"); }
function run(id: string): Run {
  return { id, role: "impl", requested_tier: "luna", label: "l", tags: {}, brief_path: "b", checkout: "c",
    cwd: "w", timeout_s: 60, deadline_at: 2000, created_at: 1, status: "running" };
}
function msg(id: string, created_at: number): Message {
  return { id, kind: "question", run_scope: "r1", sender: "r1", recipient: "controller", body: id, created_at };
}

test("v5 migration preserves existing v4 runs", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  for (let i = 0; i < 4; i++) db.exec(migrations[i]!.sql);
  db.exec("PRAGMA user_version = 4");
  db.exec("INSERT INTO runs VALUES ('r1','impl','t','l','{}','b','c','w',1,2,3,'running',NULL,NULL,NULL)");
  db.close();
  const store = openStore(p);
  assert.equal(store.getRun("r1")?.status, "running");
  store.close();
});

test("messages create recipient deliveries, list oldest first, and CAS once", () => {
  const store = openStore(tmpDb());
  store.insertRun(run("r1"));
  store.insertMessage(msg("m_000000000001", 2), ["controller", "r1"]);
  store.insertMessage(msg("m_000000000002", 1), ["controller"]);
  assert.deepEqual(store.deliveries({ recipient: "controller", states: ["sent"] }).map((d) => d.message.id),
    ["m_000000000002", "m_000000000001"]);
  assert.equal(store.deliveries({ recipient: "r1" })[0]?.state, "sent");
  assert.equal(store.casDelivery("m_000000000001", "controller", ["sent", "delivered"], { state: "answered" }), true);
  assert.equal(store.casDelivery("m_000000000001", "controller", ["sent", "delivered"], { state: "answered" }), false);
});

test("two processes CAS the same delivery and exactly one wins", async () => {
  const p = tmpDb(); const storeUrl = new URL("../../src/store/sqlite.ts", import.meta.url).href;
  const setup = openStore(p);
  setup.insertMessage(msg("m_000000000003", 1), ["controller"]); setup.close();
  const script = `import {openStore} from ${JSON.stringify(storeUrl)}; const s=openStore(process.argv[1]); console.log(s.casDelivery("m_000000000003","controller",["sent"],{state:"answered"})); s.close();`;
  const results = await Promise.all([0, 1].map(() => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, p]); let out = "", err = "";
    child.stdout.on("data", (d) => out += d); child.stderr.on("data", (d) => err += d);
    child.on("close", (code) => code === 0 ? resolve(out.trim()) : reject(new Error(err)));
  })));
  assert.deepEqual(results.sort(), ["false", "true"]);
});

test("tokens round-trip, revoke, and dataVersion observes another connection", () => {
  const p = tmpDb(); const a = openStore(p); const b = openStore(p);
  const token: TokenRow = { hash: "a".repeat(64), run_id: "r1", scopes: ["ask", "inbox", "send:controller"], issued_at: 1 };
  a.insertToken(token);
  const extendedToken = { ...token, kind: "worker" };
  assert.deepEqual(a.findToken(token.hash), extendedToken);
  const version = a.dataVersion();
  b.revokeTokens("r1", 9);
  assert.ok(a.dataVersion() > version);
  assert.deepEqual(a.findToken(token.hash), { ...extendedToken, revoked_at: 9 });
});

test("reminded_at round-trips through casDelivery and deliveries()", () => {
  const store = openStore(tmpDb());
  store.insertRun(run("r1"));
  store.insertMessage(msg("m_000000000001", 2), ["r1"]);
  // A fresh delivery has reminded_at === undefined
  const fresh = store.deliveries({ recipient: "r1" })[0];
  assert.equal(fresh.reminded_at, undefined);
  // casDelivery with reminded_at works
  assert.equal(store.casDelivery("m_000000000001", "r1", ["sent"], { reminded_at: 5 }), true);
  // And it comes back through deliveries()
  const reminded = store.deliveries({ recipient: "r1" })[0];
  assert.equal(reminded.reminded_at, 5);
  store.close();
});
