import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realProbe } from "../../src/routing/probe.ts";

async function serve(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/models`;
  return { url, close: () => (server.closeAllConnections(), new Promise<void>((r) => server.close(() => r()))) };
}

test("onPath finds executables on env.PATH only", () => {
  const dir = mkdtempSync(join(tmpdir(), "maestro-path-"));
  writeFileSync(join(dir, "fakebin"), "#!/bin/sh\n");
  chmodSync(join(dir, "fakebin"), 0o755);
  writeFileSync(join(dir, "notexec"), "x");
  chmodSync(join(dir, "notexec"), 0o644);
  const p = realProbe({ PATH: `/nonexistent:${dir}` });
  assert.equal(p.onPath("fakebin"), true);
  assert.equal(p.onPath("notexec"), false);
  assert.equal(p.onPath("missing"), false);
  assert.equal(realProbe({}).onPath("fakebin"), false);
});

test("S14: a tier without a health URL is reachable only when its binary is on PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "maestro-path-only-"));
  writeFileSync(join(dir, "worker"), "#!/bin/sh\n");
  chmodSync(join(dir, "worker"), 0o755);
  const p = realProbe({ PATH: dir });
  assert.equal(p.onPath("worker"), true);
  assert.equal(p.onPath("missing"), false);
});

test("healthy: 200 true, 500 false, refused false", async () => {
  const ok = await serve((_q, s) => s.end("{}"));
  const bad = await serve((_q, s) => ((s.statusCode = 500), s.end("no")));
  const p = realProbe({});
  assert.equal(await p.healthy(ok.url, 2000), true);
  assert.equal(await p.healthy(bad.url, 2000), false);
  await ok.close();
  assert.equal(await p.healthy(ok.url, 2000), false);
  await bad.close();
});

// S14
test("healthy: a server trickling one byte per 500 ms times out within 2.2 s", async () => {
  const s = await serve((_q, res) => {
    res.writeHead(200, { "content-length": "1000" });
    const t = setInterval(() => res.write("x"), 500);
    res.on("close", () => clearInterval(t));
  });
  const start = Date.now();
  assert.equal(await realProbe({}).healthy(s.url, 2000), false);
  assert.ok(Date.now() - start < 2200, `took ${Date.now() - start} ms`);
  await s.close();
});
