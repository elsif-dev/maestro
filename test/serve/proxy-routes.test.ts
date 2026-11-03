import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { openStore } from "../../src/store/sqlite.ts";
import { address, enqueue, type AnnotationInput } from "../../src/ux/annotations.ts";
import { createProxyServer } from "../../src/serve/proxy.ts";
import { createLocalHandler } from "../../src/serve/proxy-routes.ts";
import { liveOverlayScript } from "../../src/serve/live-overlay.ts";
import { tempDir } from "../helpers/tmp.ts";

const input = (clientId: string, url = "/a", slug = "demo"): AnnotationInput => ({
  client_id: clientId, slug, kind: "element", url, title: "Demo",
  viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
  target: { selector: "#x", snippet: "x", box: { x: 1, y: 2, w: 3, h: 4 } },
  text: "Please change this",
});

function setup(pollMs = 20, navigateAckTimeoutMs = 30, now: () => number = () => Date.now()) {
  const root = tempDir("maestro-proxy-routes-");
  const store = openStore(":memory:");
  const target = new URL("http://127.0.0.1:65530/");
  const logLines: string[] = [];
  const local = createLocalHandler({ store, root, checkout: "checkout-a", slug: "demo", target, now, pollMs, navigateAckTimeoutMs, log: (line) => logLines.push(line) });
  const server = createProxyServer({ target, slug: "demo", local });
  return { root, store, local, server, logLines };
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function get(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method: options.method ?? "GET", headers: { Host: `127.0.0.1:${port}`, ...options.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

async function withServer(fn: (port: number, state: ReturnType<typeof setup>) => Promise<void>, pollMs?: number, navigateAckTimeoutMs?: number, now?: () => number) {
  const state = setup(pollMs, navigateAckTimeoutMs, now);
  const port = await listen(state.server);
  try { await fn(port, state); }
  finally {
    state.local.close();
    await new Promise<void>((resolve) => state.server.close(() => resolve()));
    state.store.close();
    rmSync(state.root, { recursive: true, force: true });
  }
}

function post(port: number, body: string, origin: string | null = `http://127.0.0.1:${port}`) {
  return get(port, "/__maestro/annotations", {
    method: "POST",
    headers: { ...(origin === null ? {} : { Origin: origin }), "Content-Type": "application/json" },
    body,
  });
}

function postDone(port: number, id: string, body: string, origin: string | null = `http://127.0.0.1:${port}`) {
  return get(port, `/__maestro/annotations/${id}/done`, {
    method: "POST",
    headers: { ...(origin === null ? {} : { Origin: origin }), "Content-Type": "application/json" },
    body,
  });
}

function within<T>(promise: Promise<T>, message: string, ms = 1000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

test("GET health returns root, target, slug, and pid", async () => withServer(async (port, state) => {
  const response = await get(port, "/__maestro/health");
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { root: state.root, target: "http://127.0.0.1:65530/", slug: "demo", pid: process.pid });
}));

test("GET overlay.js returns javascript headers and the exact live bundle", async () => withServer(async (port) => {
  const response = await get(port, "/__maestro/overlay.js");
  assert.equal(response.status, 200);
  assert.equal(response.headers["content-type"], "text/javascript");
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.body, liveOverlayScript());
}));

test("POST annotations succeeds and repeats client_id idempotently", async () => withServer(async (port) => {
  const body = JSON.stringify(input("same"));
  const first = await post(port, body);
  const second = await post(port, body);
  assert.equal(first.status, 200);
  assert.deepEqual(JSON.parse(second.body), JSON.parse(first.body));
  assert.deepEqual(JSON.parse(first.body).state, "queued");
}));

test("POST annotations rejects wrong and missing Origin", async () => withServer(async (port) => {
  assert.equal((await post(port, JSON.stringify(input("wrong")), "http://wrong.test")).status, 403);
  assert.equal((await post(port, JSON.stringify(input("missing")), null)).status, 403);
}));

test("POST annotations returns a zod issue path for invalid body and path [] for bad JSON", async () => withServer(async (port) => {
  const invalid = await post(port, JSON.stringify({ ...input("invalid"), text: "" }));
  assert.equal(invalid.status, 400);
  assert.deepEqual(JSON.parse(invalid.body).path, ["text"]);
  const malformed = await post(port, "{");
  assert.equal(malformed.status, 400);
  assert.deepEqual(JSON.parse(malformed.body).path, []);
}));

test("POST annotations rejects a 70 KB streamed body with 413", async () => withServer(async (port) => {
  const response = await post(port, " ".repeat(70 * 1024));
  assert.equal(response.status, 413);
}));

test("GET annotations filters to this slug and the requested URL", async () => withServer(async (port, state) => {
  enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("a", "/a"), now: 1 });
  enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("b", "/b"), now: 2 });
  enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("other", "/a", "other"), now: 3 });
  const response = await get(port, "/__maestro/annotations?url=%2Fa");
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body).map((row: { url: string }) => row.url), ["/a"]);
}));

test("GET events publishes an addressed annotation within one poll and scopes to slug", async () => withServer(async (port, state) => {
  const ours = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("ours"), now: 1 });
  const other = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("other", "/a", "other"), now: 2 });
  const { response, body } = await openEvents(port, (chunk) => chunk.includes(`"id":"${ours.id}"`) && chunk.includes('"state":"addressed"'));
  assert.match(String(response.headers["content-type"]), /text\/event-stream/);
  address({ store: state.store, checkout: "checkout-a", id: ours.id, reply: "Done", now: 10 });
  address({ store: state.store, checkout: "checkout-a", id: other.id, reply: "Foreign", now: 11 });
  const event = await within(body, "SSE event timed out");
  assert.match(event, new RegExp(`"id":"${ours.id}".*"state":"addressed".*"reply":"Done"`));
  assert.doesNotMatch(event, new RegExp(other.id));
  response.destroy();
}, 20));

test("POST annotations/:id/done rejects wrong and missing Origin", async () => withServer(async (port, state) => {
  const a = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("done-origin"), now: 1 });
  assert.equal((await postDone(port, a.id, JSON.stringify({ done: true }), "http://wrong.test")).status, 403);
  assert.equal((await postDone(port, a.id, JSON.stringify({ done: true }), null)).status, 403);
}));

test("POST annotations/:id/done flips done then reopens, for a row in this handler's checkout and slug", async () => withServer(async (port, state) => {
  const a = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("done-flip"), now: 1 });

  const marked = await postDone(port, a.id, JSON.stringify({ done: true }));
  assert.equal(marked.status, 200);
  const markedBody = JSON.parse(marked.body);
  assert.equal(markedBody.done, true);
  assert.equal(markedBody.done_by, "user");

  const reopened = await postDone(port, a.id, JSON.stringify({ done: false }));
  assert.equal(reopened.status, 200);
  const reopenedBody = JSON.parse(reopened.body);
  assert.equal(reopenedBody.done, false);
  assert.equal(reopenedBody.done_by, null);
}));

test("POST annotations/:id/done 404s for a different checkout or a different slug within the same checkout, without changing the row", async () => withServer(async (port, state) => {
  const foreignCheckout = enqueue({ store: state.store, root: state.root, checkout: "checkout-b", input: input("done-foreign-checkout"), now: 1 });
  const foreignSlug = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("done-foreign-slug", "/a", "other"), now: 2 });

  assert.equal((await postDone(port, foreignCheckout.id, JSON.stringify({ done: true }))).status, 404);
  assert.equal(state.store.uxAnnotations.get(foreignCheckout.id)?.done, false);

  assert.equal((await postDone(port, foreignSlug.id, JSON.stringify({ done: true }))).status, 404);
  assert.equal(state.store.uxAnnotations.get(foreignSlug.id)?.done, false);
}));

test("GET events includes done/done_by after address() addresses an annotation", async () => withServer(async (port, state) => {
  const ours = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("done-sse-address"), now: 1 });
  const stream = await within(openEvents(port, (chunk) => chunk.includes(`"id":"${ours.id}"`) && chunk.includes('"done"')), "SSE connection timed out", 2000);
  address({ store: state.store, checkout: "checkout-a", id: ours.id, reply: "Done", now: 10 });
  const event = await within(stream.body, "SSE done event timed out", 2000);
  assert.match(event, new RegExp(`"id":"${ours.id}".*"done":true.*"done_by":"agent"`));
  stream.response.destroy();
}, 20));

test("GET events includes done/done_by after the manual done route toggles a row", async () => withServer(async (port, state) => {
  const ours = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("done-sse-route"), now: 1 });
  const stream = await within(openEvents(port, (chunk) => chunk.includes(`"id":"${ours.id}"`) && chunk.includes('"done"')), "SSE connection timed out", 2000);
  await postDone(port, ours.id, JSON.stringify({ done: true }));
  const event = await within(stream.body, "SSE done event timed out", 2000);
  assert.match(event, new RegExp(`"id":"${ours.id}".*"done":true.*"done_by":"user"`));
  stream.response.destroy();
}, 20));

test("GET events delivers done changes for two different rows updated at the same now, across separate polls", async () => {
  let clock = 1;
  await withServer(async (port, state) => {
    const a = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("same-ms-a"), now: 1 });
    const b = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("same-ms-b"), now: 1 });
    const doneA = new RegExp(`"id":"${a.id}".*"done":true`);
    const firstStream = await within(openEvents(port, (chunk) => doneA.test(chunk)), "SSE connection timed out", 2000);
    clock = 500;
    assert.equal((await postDone(port, a.id, JSON.stringify({ done: true }))).status, 200);
    await within(firstStream.body, "first row's SSE done event timed out", 2000);

    const doneB = new RegExp(`"id":"${b.id}".*"done":true`);
    const secondStream = await within(openEvents(port, (chunk) => doneB.test(chunk)), "second SSE connection timed out", 2000);
    assert.equal((await postDone(port, b.id, JSON.stringify({ done: true }))).status, 200);
    await within(secondStream.body, "second row's SSE done event timed out", 2000);

    firstStream.response.destroy();
    secondStream.response.destroy();
  }, 20, 30, () => clock);
});

test("GET events emits the latest state when the same row changes twice at the same now, across separate polls", async () => {
  let clock = 1;
  await withServer(async (port, state) => {
    const a = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("same-ms-repeat"), now: 1 });
    const doneTrue = new RegExp(`"id":"${a.id}".*"done":true`);
    const firstStream = await within(openEvents(port, (chunk) => doneTrue.test(chunk)), "SSE connection timed out", 2000);
    clock = 500;
    assert.equal((await postDone(port, a.id, JSON.stringify({ done: true }))).status, 200);
    await within(firstStream.body, "first SSE done event timed out", 2000);

    const doneFalse = new RegExp(`"id":"${a.id}".*"done":false.*"done_by":null`);
    const secondStream = await within(openEvents(port, (chunk) => doneFalse.test(chunk)), "second SSE connection timed out", 2000);
    assert.equal((await postDone(port, a.id, JSON.stringify({ done: false }))).status, 200);
    await within(secondStream.body, "second SSE done event timed out", 2000);

    firstStream.response.destroy();
    secondStream.response.destroy();
  }, 20, 30, () => clock);
});

test("lastEmitted drops entries below the cursor once it advances, and clears once the last SSE client disconnects", async () => {
  let clock = 1;
  await withServer(async (port, state) => {
    const a = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("prune-a"), now: 1 });
    const b = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("prune-b"), now: 1 });
    const c = enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input("prune-c"), now: 1 });

    const doneA = new RegExp(`"id":"${a.id}".*"done":true`);
    const firstStream = await within(openEvents(port, (chunk) => doneA.test(chunk)), "SSE connection timed out", 2000);
    clock = 500;
    assert.equal((await postDone(port, a.id, JSON.stringify({ done: true }))).status, 200);
    await within(firstStream.body, "first row's SSE done event timed out", 2000);

    const doneB = new RegExp(`"id":"${b.id}".*"done":true`);
    const secondStream = await within(openEvents(port, (chunk) => doneB.test(chunk)), "second SSE connection timed out", 2000);
    assert.equal((await postDone(port, b.id, JSON.stringify({ done: true }))).status, 200);
    await within(secondStream.body, "second row's SSE done event timed out", 2000);

    assert.equal(state.local.pendingEmittedCount(), 2);

    const doneC = new RegExp(`"id":"${c.id}".*"done":true`);
    const thirdStream = await within(openEvents(port, (chunk) => doneC.test(chunk)), "third SSE connection timed out", 2000);
    clock = 900;
    assert.equal((await postDone(port, c.id, JSON.stringify({ done: true }))).status, 200);
    await within(thirdStream.body, "third row's SSE done event timed out", 2000);

    assert.equal(state.local.pendingEmittedCount(), 1, "entries at the stale cursor value should have been pruned");

    firstStream.response.destroy();
    secondStream.response.destroy();
    thirdStream.response.destroy();
    await within(new Promise<void>((resolve) => {
      const check = () => { if (state.local.pendingEmittedCount() === 0) resolve(); else setTimeout(check, 10); };
      check();
    }), "lastEmitted was not cleared after the last client disconnected", 2000);
  }, 20, 30, () => clock);
});

test("close stops SSE polling and ends connected clients", async () => withServer(async (port, state) => {
  const ux = state.store.uxAnnotations;
  const list = ux.list;
  let polls = 0;
  ux.list = ((...args: Parameters<typeof list>) => { polls++; return list.apply(ux, args); }) as typeof ux.list;
  const { response } = await openEvents(port, () => false);
  assert.match(String(response.headers["content-type"]), /text\/event-stream/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(polls > 0);
  const closed = new Promise<void>((resolve) => response.on("close", resolve));
  state.local.close();
  await within(closed, "SSE client was not ended");
  const callsBefore = polls;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(polls, callsBefore);
}));

test("store exceptions return 500 and the server continues serving requests", async () => withServer(async (port, state) => {
  const ux = state.store.uxAnnotations;
  const insert = ux.insert;
  const clientId = `throws-${Date.now()}-${Math.random()}`;
  assert.equal(ux.byClientId(clientId), undefined);
  ux.insert = (() => { throw new Error("insert failed"); }) as typeof ux.insert;
  assert.throws(() => enqueue({ store: state.store, root: state.root, checkout: "checkout-a", input: input(clientId), now: 1 }), /insert failed/);
  assert.equal(ux.byClientId(clientId), undefined);
  const failedPost = await post(port, JSON.stringify(input(clientId)));
  assert.equal(failedPost.status, 500, JSON.stringify({ ...failedPost, logs: state.logLines }));
  ux.insert = insert;
  const listed = ux.list;
  ux.list = (() => { throw new Error("list failed"); }) as typeof ux.list;
  assert.equal((await get(port, "/__maestro/annotations")).status, 500);
  ux.list = listed;
  assert.equal((await get(port, "/__maestro/health")).status, 200);
}));

test("SSE poll errors are logged and polling continues", async () => withServer(async (port, state) => {
  const ux = state.store.uxAnnotations;
  const list = ux.list;
  let attempts = 0;
  ux.list = (() => { attempts++; throw new Error("poll failed"); }) as typeof ux.list;
  const { response } = await openEvents(port, () => false);
  await new Promise((resolve) => setTimeout(resolve, 65));
  assert.ok(attempts >= 2);
  assert.ok(state.logLines.filter((line) => line.includes("poll failed")).length >= 2);
  const closed = new Promise<void>((resolve) => response.on("close", resolve));
  state.local.close();
  await within(closed, "SSE client was not ended");
  ux.list = list;
}));

test("aborted annotation request settles quietly and does not block later routes", async () => withServer(async (port) => {
  await new Promise<void>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path: "/__maestro/annotations", method: "POST", headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, "Content-Length": "1000" } });
    const abortTimer = setTimeout(() => req.destroy(), 10);
    const failTimer = setTimeout(() => reject(new Error("abort test timed out")), 1000);
    const done = () => { clearTimeout(abortTimer); clearTimeout(failTimer); resolve(); };
    req.on("error", done);
    req.flushHeaders();
    req.write("{");
    setTimeout(done, 20);
  });
  const health = await get(port, "/__maestro/health");
  assert.equal(health.status, 200);
}));

function openEvents(port: number, shouldResolve: (contents: string) => boolean) {
  return new Promise<{ response: IncomingMessage; body: Promise<string> }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path: "/__maestro/events", headers: { Host: `127.0.0.1:${port}` } }, (response) => {
      let contents = "";
      const body = new Promise<string>((done) => response.on("data", (chunk: Buffer) => {
        contents += chunk.toString();
        if (shouldResolve(contents)) done(contents);
      }));
      resolve({ response, body });
    });
    req.on("error", reject);
    req.end();
  });
}

test('proxy navigate validates Origin and payload, then times out without an ack', async () => withServer(async (port) => {
  const origin = `http://127.0.0.1:${port}`;
  const send = (route: string, body: unknown, from: string | null = origin) => get(port, route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(from ? { Origin: from } : {}) }, body: JSON.stringify(body) });
  assert.equal((await send('/__maestro/navigate', { id: 'valid_id_1', url: '/ux/demo/' }, null)).status, 403);
  assert.equal((await send('/__maestro/navigate', { id: 'valid_id_1', url: '/ux/demo/' }, 'http://wrong.test')).status, 403);
  for (const body of [
    { id: 'short', url: '/ux/demo/' }, { id: 'x'.repeat(65), url: '/ux/demo/' }, { id: 'bad/id_1', url: '/ux/demo/' },
    { id: 'valid_id_1', url: 'javascript:alert(1)' }, { id: 'valid_id_1', url: 'data:text/html,x' }, { id: 'valid_id_1', url: 'https://evil.test/ux/demo/' },
  ]) assert.equal((await send('/__maestro/navigate', body)).status, 400, JSON.stringify(body));
  assert.equal((await send('/__maestro/navigated', { id: 'short' })).status, 400);
  assert.equal((await send('/__maestro/navigated', { id: 'unknown_1' })).status, 204);
  const stream = await openEvents(port, (body) => body.includes('event: navigate'));
  for (const url of ['/ux/demo/', `${origin}/ux/demo/screen.html`]) {
    const started = Date.now();
    const response = await send('/__maestro/navigate', { id: 'valid_id_1', url });
    assert.equal(response.status, 200); assert.deepEqual(JSON.parse(response.body), { acked: false });
    assert.ok(Date.now() - started >= 20, 'proxy navigate must wait for an acknowledgement');
  }
  const broadcast = await within(stream.body, 'proxy navigate event timed out');
  assert.match(broadcast, /event: navigate/);
  assert.match(broadcast, /"id":"valid_id_1"/);
  assert.doesNotMatch(broadcast, /"id":"short"|bad\/id_1|javascript:|data:text\/html|evil\.test/);
  stream.response.destroy();
}));

test('proxy navigate rejects a reused pending id with 409 before broadcasting again', async () => withServer(async (port) => {
  const origin = `http://127.0.0.1:${port}`;
  const send = (body: unknown, route = '/__maestro/navigate') => get(port, route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const stream = await openEvents(port, (body) => body.includes('event: navigate'));
  try {
    const pending = send({ id: 'dup_id_123', url: '/ux/demo/' });
    await within(stream.body, 'proxy navigate event timed out'); // the broadcast: proof the waiter is registered
    assert.equal((await send({ id: 'dup_id_123', url: '/ux/demo/other.html' })).status, 409);
    assert.equal((await send({ id: 'dup_id_123', url: 'javascript:alert(1)' })).status, 400, 'a malformed request stays 400 even with a pending id');
    assert.equal((await send({ id: 'dup_id_123' }, '/__maestro/navigated')).status, 204);
    assert.deepEqual(JSON.parse((await pending).body), { acked: true });
  } finally { stream.response.destroy(); }
}, undefined, 5000)); // a long ack timeout so the first waiter cannot settle before the duplicate arrives

test('proxy broadcasts navigate to every local SSE client and accepts the first ack', async () => withServer(async (port) => {
  const origin = `http://127.0.0.1:${port}`;
  const streams = await Promise.all([openEvents(port, (body) => body.includes('event: navigate')), openEvents(port, (body) => body.includes('event: navigate'))]);
  try {
    const pending = get(port, '/__maestro/navigate', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'proxy_id_1', url: '/ux/demo/' }) });
    const messages = await within(Promise.all(streams.map((stream) => stream.body)), 'proxy navigate event timed out');
    for (const message of messages) assert.match(message, /event: navigate\ndata: \{"id":"proxy_id_1","url":"\/ux\/demo\/"\}/);
    const ack = await get(port, '/__maestro/navigated', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'proxy_id_1' }) });
    assert.equal(ack.status, 204);
    assert.deepEqual(JSON.parse((await pending).body), { acked: true });
  } finally { streams.forEach((stream) => stream.response.destroy()); }
}, undefined, 10_000));
