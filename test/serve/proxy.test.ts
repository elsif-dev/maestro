import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { request } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createProxyServer, type LocalHandler } from '../../src/serve/proxy.ts';
import { createUpstream, listen, close } from '../helpers/upstream.ts';
import { reservePort } from '../helpers/ports.ts';

const noopLocal: LocalHandler = (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('local'); };

function httpGet(port: number, path: string, o?: { headers?: Record<string, string>; host?: string }) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    request({ hostname: '127.0.0.1', port, path, headers: { Host: o?.host ?? `127.0.0.1:${port}`, ...o?.headers }, signal: AbortSignal.timeout(5000) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject).end();
  });
}

function httpSend(port: number, method: string, path: string, body: string, o?: { headers?: Record<string, string> }) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: { Host: `127.0.0.1:${port}`, ...o?.headers }, signal: AbortSignal.timeout(5000) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
    req.end(body);
  });
}

async function fixture(t: import('node:test').TestContext, handler: Parameters<typeof createUpstream>[0], o?: { local?: LocalHandler; overlayOnError?: boolean; upgrade?: Parameters<typeof createUpstream>[1]; maxInjectBytes?: number; headersTimeoutMs?: number; bodyTimeoutMs?: number; target?: URL }) {
  const upstream = createUpstream(handler, o?.upgrade ? { upgrade: o.upgrade } : undefined);
  const upstreamPort = await listen(upstream);
  const target = o?.target ?? new URL(`http://127.0.0.1:${upstreamPort}/`);
  const proxy = createProxyServer({ target, slug: 'demo', local: o?.local ?? noopLocal, overlayOnError: o?.overlayOnError, maxInjectBytes: o?.maxInjectBytes, headersTimeoutMs: o?.headersTimeoutMs, bodyTimeoutMs: o?.bodyTimeoutMs });
  const proxyPort = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });
  return { upstream, upstreamPort, proxy, proxyPort };
}

test('forwards GET/POST/PUT with method, path, query, body and sets forwarded headers', async (t) => {
  const seen: { method?: string; url?: string; host?: string; xfh?: string; xfp?: string; xff?: string } = {};
  const f = await fixture(t, (req, res) => {
    seen.method = req.method; seen.url = req.url; seen.host = req.headers.host;
    seen.xfh = req.headers['x-forwarded-host'] as string; seen.xfp = req.headers['x-forwarded-proto'] as string; seen.xff = req.headers['x-forwarded-for'] as string;
    const body: Buffer[] = [];
    req.on('data', (chunk: Buffer) => body.push(chunk));
    req.on('end', () => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(Buffer.concat(body)); });
  });
  const get = await httpGet(f.proxyPort, '/a/b?x=1');
  assert.equal(get.status, 200);
  assert.equal(seen.method, 'GET');
  assert.equal(seen.url, '/a/b?x=1');
  assert.equal(seen.host, `127.0.0.1:${f.upstreamPort}`);
  assert.equal(seen.xfh, `127.0.0.1:${f.proxyPort}`);
  assert.equal(seen.xfp, 'http');
  assert.ok(seen.xff);

  const post = await httpSend(f.proxyPort, 'POST', '/create', 'hello-post', { headers: { 'Content-Type': 'text/plain' } });
  assert.equal(post.body.toString(), 'hello-post');

  const put = await httpSend(f.proxyPort, 'PUT', '/update', 'hello-put', { headers: { 'Content-Type': 'text/plain' } });
  assert.equal(put.body.toString(), 'hello-put');
});

test('strips hop-by-hop headers both ways, including names listed in Connection', async (t) => {
  let upstreamSawKeepAlive = false;
  let upstreamSawXCustom = false;
  const f = await fixture(t, (req, res) => {
    upstreamSawKeepAlive = 'keep-alive' in req.headers;
    upstreamSawXCustom = 'x-drop-me' in req.headers;
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Keep-Alive': 'timeout=42', Connection: 'x-drop-me-resp', 'X-Drop-Me-Resp': 'y', 'X-Keep-Me': 'z' });
    res.end('ok');
  });
  const r = await httpGet(f.proxyPort, '/', { headers: { Connection: 'x-drop-me', 'Keep-Alive': 'timeout=5', 'X-Drop-Me': 'y' } });
  assert.equal(upstreamSawKeepAlive, false);
  assert.equal(upstreamSawXCustom, false);
  // The proxy->client hop is free to set its own Keep-Alive for its own connection;
  // only the upstream's hop-by-hop value must not leak through.
  assert.notEqual(r.headers['keep-alive'], 'timeout=42');
  assert.equal(r.headers['x-drop-me-resp'], undefined);
  assert.equal(r.headers['x-keep-me'], 'z');
});

test('chunked response: client receives the first chunk before upstream ends', async (t) => {
  const f = await fixture(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('first-chunk');
    setTimeout(() => res.end('-second-chunk'), 200);
  });
  const result = await new Promise<{ firstAt: number; full: string }>((resolve, reject) => {
    request({ hostname: '127.0.0.1', port: f.proxyPort, path: '/', headers: { Host: `127.0.0.1:${f.proxyPort}` }, signal: AbortSignal.timeout(5000) }, (res) => {
      let full = '';
      let firstAt = 0;
      res.on('data', (chunk: Buffer) => { if (firstAt === 0) firstAt = Date.now(); full += chunk.toString(); });
      res.on('end', () => resolve({ firstAt, full }));
    }).on('error', reject).end();
  });
  assert.ok(Date.now() - result.firstAt >= 150, 'first chunk should have arrived well before the end');
  assert.equal(result.full, 'first-chunk-second-chunk');
});

test('SSE text/event-stream passes through unbuffered', async (t) => {
  const f = await fixture(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: one\n\n');
    res.end();
  });
  const r = await httpGet(f.proxyPort, '/events');
  assert.equal(r.status, 200);
  assert.match(String(r.headers['content-type']), /text\/event-stream/);
  assert.equal(r.body.toString(), 'data: one\n\n');
});

test('302 Location on the target origin becomes relative; foreign Location is untouched', async (t) => {
  const f = await fixture(t, (req, res) => {
    if (req.url === '/redirect-local') { res.writeHead(302, { Location: `http://127.0.0.1:${f.upstreamPort}/x` }); res.end(); return; }
    res.writeHead(302, { Location: 'http://example.com/elsewhere' });
    res.end();
  });
  const local = await httpGet(f.proxyPort, '/redirect-local');
  assert.equal(local.headers.location, '/x');
  const foreign = await httpGet(f.proxyPort, '/redirect-foreign');
  assert.equal(foreign.headers.location, 'http://example.com/elsewhere');
});

test('Set-Cookie Domain naming the target host is dropped; other attributes kept', async (t) => {
  const f = await fixture(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Set-Cookie': [`a=1; Domain=127.0.0.1; Path=/`, `b=2; Domain=other.test; Path=/`] });
    res.end('ok');
  });
  const r = await httpGet(f.proxyPort, '/');
  const cookies = r.headers['set-cookie'] as string[];
  assert.equal(cookies.length, 2);
  assert.doesNotMatch(cookies[0]!, /domain=/i);
  assert.match(cookies[0]!, /Path=\//);
  assert.match(cookies[1]!, /Domain=other\.test/i);
});

test('HTML response is injected with a nonce matching the patched CSP header; content-length correct; no content-encoding', async (t) => {
  const html = '<html><head></head><body><h1>Hi</h1></body></html>';
  const f = await fixture(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'Text/HTML; charset=UTF-8', 'Content-Security-Policy': "default-src 'self'" });
    res.end(html);
  });
  const r = await httpGet(f.proxyPort, '/');
  assert.equal(r.status, 200);
  const body = r.body.toString('utf8');
  const nonceMatch = body.match(/<script nonce="([^"]+)" src="\/__maestro\/overlay\.js" data-maestro-slug="demo"><\/script>/);
  assert.ok(nonceMatch, 'overlay script present');
  assert.doesNotMatch(body, /maestro-feedback|>Feedback<|>Pin<|fetch\('\/feedback'/);
  const nonce = nonceMatch![1];
  assert.ok(String(r.headers['content-security-policy']).includes(`'nonce-${nonce}'`));
  assert.equal(Number(r.headers['content-length']), Buffer.byteLength(body));
  assert.equal(r.headers['content-encoding'], undefined);
});

test('HTML response keeps unrestricted app scripts when CSP has no script sources', async (t) => {
  const policy = "base-uri 'self'; frame-ancestors 'self'";
  const html = '<html><body><script src="/app.js"></script><script>window.appReady = true</script></body></html>';
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': policy });
    res.end(html);
  });
  const r = await httpGet(f.proxyPort, '/');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-security-policy'], policy);
  const body = r.body.toString('utf8');
  assert.match(body, /<script src="\/app\.js"><\/script>/);
  assert.match(body, /<script>window\.appReady = true<\/script>/);
  assert.match(body, /<script nonce="[^"]+" src="\/__maestro\/overlay\.js" data-maestro-slug="demo"><\/script>/);
});

test('gzip HTML upstream is decoded and injected; gzip image passes through byte-identical', async (t) => {
  const html = '<html><body>hi</body></html>';
  const imageBytes = Buffer.from([1, 2, 3, 4, 5, 250, 251]);
  const f = await fixture(t, (req, res) => {
    if (req.url === '/page.html') {
      const gz = gzipSync(Buffer.from(html, 'utf8'));
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip', 'Content-Length': String(gz.length) });
      res.end(gz);
      return;
    }
    const gz = gzipSync(imageBytes);
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip', 'Content-Length': String(gz.length) });
    res.end(gz);
  });
  const page = await httpGet(f.proxyPort, '/page.html');
  assert.match(page.body.toString('utf8'), /__maestro\/overlay\.js/);
  assert.equal(page.headers['content-encoding'], undefined);

  const image = await httpGet(f.proxyPort, '/img.png');
  assert.equal(image.headers['content-encoding'], 'gzip');
  assert.deepEqual(image.body, gzipSync(imageBytes));
});

test('HEAD on an HTML route is not injected', async (t) => {
  const f = await fixture(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    if (req.method === 'HEAD') { res.end(); return; }
    res.end('<html><body>hi</body></html>');
  });
  const r = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    request({ hostname: '127.0.0.1', port: f.proxyPort, path: '/', method: 'HEAD', headers: { Host: `127.0.0.1:${f.proxyPort}` }, signal: AbortSignal.timeout(5000) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject).end();
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 0);
});

test('/__maestro/ paths go to the local handler and never reach upstream', async (t) => {
  let upstreamHit = false;
  const f = await fixture(t, (_req, res) => { upstreamHit = true; res.writeHead(200).end('upstream'); }, {
    local: (req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ path: req.url })); },
  });
  const r = await httpGet(f.proxyPort, '/__maestro/anything');
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body.toString()), { path: '/__maestro/anything' });
  assert.equal(upstreamHit, false);
});

test('WebSocket upgrade: raw 101 handshake through the proxy, then bytes echo both ways', async (t) => {
  const f = await fixture(t, (_req, res) => { res.writeHead(404).end(); });
  const socket = connect(f.proxyPort, '127.0.0.1');
  const handshake = await new Promise<string>((resolve) => {
    let buf = '';
    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      if (buf.includes('\r\n\r\n')) resolve(buf);
    });
    socket.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${f.proxyPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
  });
  assert.match(handshake, /101 Switching Protocols/);
  const echoed = await new Promise<string>((resolve) => {
    socket.removeAllListeners('data');
    socket.on('data', (chunk: Buffer) => resolve(chunk.toString()));
    socket.write('ping-bytes');
  });
  assert.equal(echoed, 'ping-bytes');
  // Destroyed here, not via t.after: fixture's own t.after (registered first,
  // so it runs first) awaits the proxy and upstream server closing, which
  // would otherwise deadlock waiting on this still-open raw socket.
  socket.destroy();
});

test('upgrade under /__maestro/ is refused', async (t) => {
  const f = await fixture(t, (_req, res) => { res.writeHead(404).end(); });
  const socket = connect(f.proxyPort, '127.0.0.1');
  t.after(() => socket.destroy());
  const outcome = await new Promise<'closed' | 'data'>((resolve) => {
    socket.on('close', () => resolve('closed'));
    socket.on('data', () => resolve('data'));
    socket.write(
      `GET /__maestro/ws HTTP/1.1\r\nHost: 127.0.0.1:${f.proxyPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
  });
  assert.equal(outcome, 'closed');
});

test('wrong Host header gets 403', async (t) => {
  const f = await fixture(t, (_req, res) => { res.writeHead(200).end('upstream'); });
  const r = await httpGet(f.proxyPort, '/', { host: 'evil.test' });
  assert.equal(r.status, 403);
});

test('upstream down gets a 502 HTML page naming the target and containing the overlay script tag', async (t) => {
  // A reserved port nothing binds: a released listen(0) port could be taken by a concurrent
  // listen(0) before the proxy dials it, and the proxy would get an answer, not a 502 (#347).
  const upstreamPort = await reservePort();
  const proxy = createProxyServer({ target: new URL(`http://127.0.0.1:${upstreamPort}/`), slug: 'demo', local: noopLocal });
  const proxyPort = await listen(proxy);
  t.after(async () => { await close(proxy); });
  const r = await httpGet(proxyPort, '/');
  assert.equal(r.status, 502);
  assert.match(r.body.toString(), new RegExp(String(upstreamPort)));
  assert.match(r.body.toString(), /__maestro\/overlay\.js/);
});

test('upstream resets mid-body: client response ends with an error, and the proxy keeps serving the next request', async (t) => {
  let first = true;
  const f = await fixture(t, (req, res) => {
    if (first && req.url === '/reset') {
      first = false;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('partial-');
      setTimeout(() => res.destroy(), 50);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok-after-reset');
  });
  const resetResult = await new Promise<{ ended: boolean; errored: boolean }>((resolve) => {
    request({ hostname: '127.0.0.1', port: f.proxyPort, path: '/reset', headers: { Host: `127.0.0.1:${f.proxyPort}` } }, (res) => {
      let errored = false;
      res.on('error', () => { errored = true; });
      res.on('close', () => resolve({ ended: res.complete, errored }));
      res.resume();
    }).end();
  });
  assert.equal(resetResult.ended, false);
  const next = await httpGet(f.proxyPort, '/after');
  assert.equal(next.status, 200);
  assert.equal(next.body.toString(), 'ok-after-reset');
});

test('client aborts a streaming download: the upstream request socket is closed', async (t) => {
  let upstreamSocketClosed = false;
  const f = await fixture(t, (req, res) => {
    req.socket.on('close', () => { upstreamSocketClosed = true; });
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('chunk-1');
    const interval = setInterval(() => { if (!res.writableEnded) res.write('chunk-n'); }, 20);
    res.on('close', () => clearInterval(interval));
  });
  const controller = new AbortController();
  await new Promise<void>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: f.proxyPort, path: '/stream', headers: { Host: `127.0.0.1:${f.proxyPort}` }, signal: controller.signal }, (res) => {
      res.once('data', () => { controller.abort(); resolve(); });
      res.on('error', () => {});
    });
    req.on('error', () => {});
    req.on('abort', () => resolve());
    req.end();
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(upstreamSocketClosed, true);
});

test('a known-length HTML body above maxInjectBytes passes through byte-identical', async (t) => {
  const html = `<html><body>${'x'.repeat(200)}</body></html>`;
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': String(Buffer.byteLength(html)) });
    res.end(html);
  }, { maxInjectBytes: 20 });
  const r = await httpGet(f.proxyPort, '/');
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), html);
  assert.doesNotMatch(r.body.toString('utf8'), /__maestro\/overlay\.js/);
  assert.equal(Number(r.headers['content-length']), Buffer.byteLength(html));
});

test('a chunked HTML body crossing maxInjectBytes mid-stream arrives complete and uninjected', async (t) => {
  const part1 = 'a'.repeat(15);
  const part2 = 'b'.repeat(15);
  const part3 = '<html></html>';
  const full = part1 + part2 + part3;
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.write(part1);
    res.write(part2);
    res.end(part3);
  }, { maxInjectBytes: 20 });
  const r = await httpGet(f.proxyPort, '/');
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), full);
  assert.doesNotMatch(r.body.toString('utf8'), /__maestro\/overlay\.js/);
});

test('an upstream that never responds gets a 504 page after headersTimeoutMs', async (t) => {
  const f = await fixture(t, (_req, _res) => { /* never respond */ }, { headersTimeoutMs: 150 });
  const r = await httpGet(f.proxyPort, '/');
  assert.equal(r.status, 504);
  assert.match(r.body.toString(), new RegExp(String(f.upstreamPort)));
});

test('an HTML upstream that sends headers then stalls gets a 504 while the proxy stays usable', async (t) => {
  const f = await fixture(t, (req, res) => {
    if (req.url === '/stalled') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.flushHeaders();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('healthy');
  }, { headersTimeoutMs: 150, bodyTimeoutMs: 150 });
  assert.equal((await httpGet(f.proxyPort, '/stalled')).status, 504);
  assert.equal((await httpGet(f.proxyPort, '/healthy')).body.toString(), 'healthy');
});

test('an SSE upstream that sends headers then idles past headersTimeoutMs stays open', async (t) => {
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // Flush headers immediately, as a real SSE server does; otherwise Node
    // buffers them until the first write, and the proxy would (correctly)
    // see no headers within headersTimeoutMs.
    res.flushHeaders();
    setTimeout(() => { res.write('data: late\n\n'); res.end(); }, 400);
  }, { headersTimeoutMs: 150 });
  const r = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    request({ hostname: '127.0.0.1', port: f.proxyPort, path: '/', headers: { Host: `127.0.0.1:${f.proxyPort}` }, signal: AbortSignal.timeout(5000) }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    }).on('error', reject).end();
  });
  assert.equal(r.status, 200);
  assert.equal(r.body, 'data: late\n\n');
});

test('a 302 to a loopback alias of the target (localhost vs 127.0.0.1) on the same port is rewritten', async (t) => {
  const f = await fixture(t, (_req, res) => {
    res.writeHead(302, { Location: `http://localhost:${f.upstreamPort}/x` });
    res.end();
  });
  const r = await httpGet(f.proxyPort, '/');
  assert.equal(r.headers.location, '/x');
});
