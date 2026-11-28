import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { netProbe } from "../../src/ports/probe.ts";
import { reservePort } from "../helpers/ports.ts";

test("netProbe reports a free port free and a held port busy", async () => {
  // A reserved port, not a released listen(0) one: a concurrent listen(0) or outgoing connection
  // could take that before the second probe (#347).
  const port = await reservePort();
  assert.equal(await netProbe.isFree(port), true);
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  assert.equal(await netProbe.isFree(port), false);
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  assert.equal(await netProbe.isFree(port), true);
});
