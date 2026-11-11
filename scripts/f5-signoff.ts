#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer } from "../src/mcp/tools.ts";
import type { LeaseDeps } from "../src/lease/db.ts";
import type { HistoryReader } from "../src/lease/size.ts";

type Client = ReturnType<typeof link>;
function link(server: { connect: (transport: unknown) => Promise<void> }) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (message: any) => void>();
  client.onmessage = (message: any) => { if ("id" in message) pending.get(Number(message.id))?.(message); };
  let nextId = 0;
  const request = (method: string, params: unknown) => new Promise<any>((resolveRequest) => {
    const id = ++nextId;
    pending.set(id, resolveRequest);
    void client.send({ jsonrpc: "2.0", id, method, params });
  });
  return {
    start: async () => {
      await server.connect(transport);
      const initialized = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "f5-signoff", version: "1" } });
      assert.ok(initialized.result, JSON.stringify(initialized));
      await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    },
    call: (name: string, args: unknown) => request("tools/call", { name, arguments: args }),
    close: () => client.close(),
  };
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "maestro-f5-signoff-"));
  const dbPath = join(root, "home", ".maestro", "leases.db");
  assert.ok(resolve(dbPath).startsWith(resolve(root) + sep), "sign-off lease DB must be inside its temporary root");
  const home = join(root, "home");
  const checkout = join(root, "checkout");
  mkdirSync(join(home, ".maestro"), { recursive: true, mode: 0o700 });
  mkdirSync(checkout, { recursive: true });
  let now = 1_000;
  const starts = new Map<number, string | null>([[701, "701"], [702, "702"]]);
  const leaseDeps: LeaseDeps = {
    env: { HOME: home, MAESTRO_HOME: home, MAESTRO_LEASE_CAPACITY: "1" }, homedir: () => home,
    now: () => now, procStart: (pid) => starts.get(pid) ?? null, bootId: () => "f5-signoff-boot",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
  const sizeReader: HistoryReader = () => [];
  const context = { env: leaseDeps.env, now: () => now };
  const makeServer = (pid: number) => createServer(() => context as any, checkout, leaseDeps.env, undefined, undefined, {
    dbPath, leaseDeps, cap: 1, maxWaitS: undefined, sizeReader, parentPid: pid,
  });
  let a: Client | undefined;
  let b: Client | undefined;
  const transcript = (session: string, tool: string, args: unknown, response: any, expected: (value: any) => void) => {
    const result = response.result;
    const value = result?.structuredContent ?? result?.content?.[0]?.text ?? response.error;
    let status = "✓";
    try { expected(response); } catch (error) { status = "MISMATCH"; }
    console.log(`${session}  ${tool} ${JSON.stringify(args)}\n  ${JSON.stringify(value)}  ${status}`);
    if (status === "MISMATCH") throw new Error(`${session} ${tool} response mismatch: ${JSON.stringify(response)}`);
  };
  const call = async (session: string, client: Client, tool: string, args: unknown, expected: (response: any) => void) => {
    const response = await client.call(tool, args);
    transcript(session, tool, args, response, expected);
    now += 1;
    return response;
  };
  const state = (wanted: string) => (r: any) => assert.equal(r.result?.structuredContent?.state, wanted);
  const noError = (r: any) => assert.notEqual(r.result?.isError, true);
  const idOf = (r: any) => Number(r.result.structuredContent.lease_id);
  try {
    a = link(makeServer(701)); b = link(makeServer(702));
    await a.start(); await b.start();
    const grantedA = await call("A", a, "lease_acquire", { command: "npm run build" }, (r) => { noError(r); state("granted")(r); });
    const idA = idOf(grantedA);
    const queuedB = await call("B", b, "lease_acquire", { command: "npm test" }, (r) => { noError(r); state("queued")(r); assert.equal(r.result.structuredContent.lease_position, 1); });
    const idB = idOf(queuedB);
    now += 30_000;
    await call("B", b, "lease_poll", { lease_id: idB }, (r) => {
      state("queued")(r);
      assert.equal(r.result.structuredContent.lease_wait_s, 30);
    });
    await call("A", a, "lease_release", { lease_id: idA }, state("released"));
    await call("B", b, "lease_poll", { lease_id: idB }, state("granted"));
    await call("B", b, "lease_release", { lease_id: idB }, state("released"));

    const holder = await call("A", a, "lease_acquire", { command: "npm run lint" }, state("granted"));
    const cancelledWaiter = await call("B", b, "lease_acquire", { command: "npm run typecheck" }, (r) => { state("queued")(r); assert.equal(r.result.structuredContent.lease_position, 1); });
    const cancelledId = idOf(cancelledWaiter);
    await call("B", b, "lease_cancel", { lease_id: cancelledId }, state("cancelled"));
    await call("B", b, "lease_poll", { lease_id: cancelledId }, state("cancelled"));
    const retry = await call("A", a, "lease_acquire", { command: "npm run lint" }, (r) => { state("granted")(r); assert.equal(idOf(r), idOf(holder)); });
    assert.equal(idOf(retry), idOf(holder));
    await call("A", a, "lease_release", { lease_id: idOf(holder) }, state("released"));
    await call("A", a, "lease_release", { lease_id: idOf(holder) }, state("released"));

    const privateLease = await call("A", a, "lease_acquire", { command: "npm run docs" }, state("granted"));
    const secretId = idOf(privateLease);
    const foreign = await call("B", b, "lease_poll", { lease_id: secretId }, (r) => { assert.equal(r.result.isError, true); assert.equal(r.result.content[0].text, "lease unavailable to this owner"); });
    const unknown = await call("B", b, "lease_poll", { lease_id: 999999 }, (r) => { assert.equal(r.result.isError, true); assert.equal(r.result.content[0].text, foreign.result.content[0].text); });
    void unknown;
    // A different start token models PID reuse: the controller remains addressable,
    // while the lease's captured process identity is no longer alive.
    starts.set(701, "701-reused");
    await call("B", b, "lease_acquire", { command: "npm run reclaim-trigger" }, state("granted"));
    await call("A", a, "lease_poll", { lease_id: secretId }, state("reclaimed"));
    console.log("S13 transcript checks passed.");
  } finally {
    await Promise.allSettled([a?.close(), b?.close()]);
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
