import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { netProbe } from "../../src/ports/probe.ts";

test("netProbe reports a free port free and a held port busy", async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  assert.equal(await netProbe.isFree(address.port), false);
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  assert.equal(await netProbe.isFree(address.port), true);
});
