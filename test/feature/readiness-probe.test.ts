import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { probeReadiness } from "../../src/feature/readiness-probe.ts";

test("readiness probe treats a loopback redirect as reachable without following it", async (t) => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(302, { Location: "https://example.invalid/redirect-target" });
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const result = await probeReadiness([{ label: "S1", url: `http://127.0.0.1:${address.port}/`, probe: true }]);

  assert.equal(requests, 1);
  assert.equal(result[0]?.status, 302);
});

test("readiness probe reports HTTP and connection failure reasons", async () => {
  const httpFailure = await probeReadiness([{ label: "S1", url: "http://127.0.0.1/", probe: true }], async () => new Response("missing", { status: 404 }));
  assert.equal(httpFailure[0]?.status, "failed 404");

  const connectionFailure = await probeReadiness([{ label: "S2", url: "http://127.0.0.1/", probe: true }], async () => {
    throw Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }) });
  });
  assert.match(String(connectionFailure[0]?.status), /failed: .*connection refused/);
});
