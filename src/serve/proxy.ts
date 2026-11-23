import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { decodeBody, injectOverlay, isInjectable, newNonce, patchCsp } from './inject.ts';
import { escapeHtml } from './page.ts';

export type LocalHandler = (req: IncomingMessage, res: ServerResponse) => void;

type Headers = Record<string, string | string[]>;

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade']);

function stripHopByHop(headers: IncomingMessage['headers']): Headers {
  const connectionHeader = headers.connection;
  const named = new Set<string>();
  if (connectionHeader) {
    const values = Array.isArray(connectionHeader) ? connectionHeader.join(',') : connectionHeader;
    for (const name of values.split(',')) {
      const trimmed = name.trim().toLowerCase();
      if (trimmed) named.add(trimmed);
    }
  }
  const out: Headers = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(lower) || lower.startsWith('proxy-') || named.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function sameTargetOrigin(candidate: URL, target: URL): boolean {
  if (candidate.protocol !== target.protocol || candidate.port !== target.port) return false;
  if (candidate.hostname.toLowerCase() === target.hostname.toLowerCase()) return true;
  return isLoopbackHost(candidate.hostname) && isLoopbackHost(target.hostname);
}

function rewriteLocation(headers: Headers, target: URL): void {
  const location = firstHeader(headers.location);
  if (location === undefined) return;
  let locationUrl: URL;
  try { locationUrl = new URL(location, target); } catch { return; }
  if (sameTargetOrigin(locationUrl, target)) headers.location = locationUrl.pathname + locationUrl.search + locationUrl.hash;
}

function rewriteSetCookie(headers: Headers, target: URL): void {
  const raw = headers['set-cookie'];
  if (raw === undefined) return;
  const cookies = Array.isArray(raw) ? raw : [raw];
  const targetHost = target.hostname.toLowerCase();
  headers['set-cookie'] = cookies.map((cookie) =>
    cookie.replace(/;\s*Domain=([^;]*)/i, (match, domain: string) => {
      const normalized = domain.trim().replace(/^\./, '').toLowerCase();
      const matchesTarget = normalized === targetHost || (isLoopbackHost(normalized) && isLoopbackHost(targetHost));
      return matchesTarget ? '' : match;
    }));
}

function errorPage(target: URL, slug: string, overlayOnError: boolean, status: number, title: string): Buffer {
  const fragment = `<!doctype html><html><body><h1>${status} ${escapeHtml(title)}</h1><p>Could not reach ${escapeHtml(target.toString())}</p></body></html>`;
  const body = overlayOnError ? injectOverlay(fragment, { nonce: newNonce(), slug }) : fragment;
  return Buffer.from(body, 'utf8');
}

function hostGuard(req: IncomingMessage, port: number): boolean {
  return req.headers.host === `127.0.0.1:${port}` || req.headers.host === `localhost:${port}`;
}

function writeUpgradeRequest(socket: Socket, req: IncomingMessage, target: URL): void {
  const lines = [`${req.method} ${req.url} HTTP/1.1`];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!;
    if (name.toLowerCase() === 'host') continue;
    lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
  }
  lines.push(`Host: ${target.host}`, '', '');
  socket.write(lines.join('\r\n'));
}

const DEFAULT_MAX_INJECT_BYTES = 8 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 30_000;
const DEFAULT_BODY_TIMEOUT_MS = 120_000;

export function createProxyServer(o: { target: URL; slug: string; local: LocalHandler & { close?: () => void }; overlayOnError?: boolean; maxInjectBytes?: number; connectTimeoutMs?: number; headersTimeoutMs?: number; bodyTimeoutMs?: number; log?: (line: string) => void }): Server {
  const { target, slug, local } = o;
  const overlayOnError = o.overlayOnError ?? true;
  const maxInjectBytes = o.maxInjectBytes ?? DEFAULT_MAX_INJECT_BYTES;
  const headersTimeoutMs = o.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  const connectTimeoutMs = o.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const bodyTimeoutMs = o.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS;
  const log = o.log ?? ((line: string) => console.error(line));

  function fail(res: ServerResponse, error: unknown): void {
    if (res.destroyed || res.writableEnded) return;
    log(`proxy ${target} failed: ${String(error)}`);
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(500).end();
  }

  function gatewayTimeout(res: ServerResponse): void {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) { res.destroy(); return; }
    const body = errorPage(target, slug, overlayOnError, 504, 'Gateway Timeout');
    res.writeHead(504, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(body.length) });
    res.end(body);
  }

  function proxyPort(): number {
    const address = server.address();
    return address && typeof address !== 'string' ? address.port : 0;
  }

  function streamUnmodified(res: ServerResponse, upstreamRes: IncomingMessage, status: number, headers: Headers): void {
    let ended = false;
    res.writeHead(status, headers as OutgoingHttpHeaders);
    upstreamRes.on('end', () => { ended = true; });
    upstreamRes.on('close', () => { if (!ended && !res.writableEnded) res.destroy(); });
    upstreamRes.on('error', (error) => fail(res, error));
    upstreamRes.pipe(res);
  }

  function handleUpstreamResponse(req: IncomingMessage, res: ServerResponse, upstreamRes: IncomingMessage): void {
    const status = upstreamRes.statusCode ?? 502;
    const contentType = firstHeader(upstreamRes.headers['content-type']);
    const headers = stripHopByHop(upstreamRes.headers);
    rewriteLocation(headers, target);
    rewriteSetCookie(headers, target);

    if (!isInjectable({ method: req.method ?? 'GET', status, contentType })) {
      streamUnmodified(res, upstreamRes, status, headers);
      return;
    }

    const contentLengthHeader = firstHeader(headers['content-length']);
    const contentLength = contentLengthHeader !== undefined ? Number(contentLengthHeader) : undefined;
    if (contentLength !== undefined && contentLength > maxInjectBytes) {
      streamUnmodified(res, upstreamRes, status, headers);
      return;
    }

    let ended = false;
    let overflowed = false;
    const chunks: Buffer[] = [];
    let size = 0;

    upstreamRes.on('data', (chunk: Buffer) => {
      try {
        if (overflowed) return;
        size += chunk.length;
        chunks.push(chunk);
        if (size > maxInjectBytes) {
          overflowed = true;
          log(`proxy response from ${target} exceeded maxInjectBytes (${maxInjectBytes}); passing through uninjected`);
          const liveHeaders = { ...headers };
          delete liveHeaders['content-length'];
          res.writeHead(status, liveHeaders as OutgoingHttpHeaders);
          res.write(Buffer.concat(chunks));
          chunks.length = 0;
          upstreamRes.pipe(res);
        }
      } catch (error) { fail(res, error); upstreamRes.destroy(); }
    });
    upstreamRes.on('close', () => { if (!ended && !res.writableEnded) res.destroy(); });
    upstreamRes.on('end', () => {
      try {
        ended = true;
        if (overflowed) return;
        const raw = Buffer.concat(chunks);
        const encoding = firstHeader(headers['content-encoding']);
        const decoded = decodeBody(raw, encoding);
        if (decoded === undefined) {
          res.writeHead(status, headers as OutgoingHttpHeaders);
          res.end(raw);
          return;
        }
        const nonce = newNonce();
        const html = injectOverlay(decoded.toString('utf8'), { nonce, slug });
        delete headers['content-encoding'];
        const csp = firstHeader(headers['content-security-policy']);
        if (csp !== undefined) headers['content-security-policy'] = patchCsp(csp, nonce);
        const body = Buffer.from(html, 'utf8');
        headers['content-length'] = String(body.length);
        res.writeHead(status, headers as OutgoingHttpHeaders);
        res.end(body);
      } catch (error) { fail(res, error); }
    });
    upstreamRes.on('error', (error) => fail(res, error));
  }

  function forward(req: IncomingMessage, res: ServerResponse): void {
    const headers = stripHopByHop(req.headers);
    headers.host = target.host;
    headers['x-forwarded-host'] = req.headers.host ?? '';
    headers['x-forwarded-proto'] = 'http';
    headers['x-forwarded-for'] = req.socket.remoteAddress ?? '';
    headers['accept-encoding'] = 'identity';

    let timedOut = false;
    const upstreamReq = httpRequest({
      hostname: target.hostname,
      port: target.port === '' ? 80 : Number(target.port),
      method: req.method,
      path: req.url,
      headers,
    }, (upstreamRes) => {
      clearTimeout(headersTimer);
      if (!/^text\/event-stream\b/i.test(firstHeader(upstreamRes.headers['content-type']) ?? '')) {
        upstreamRes.setTimeout(bodyTimeoutMs, () => {
          timedOut = true;
          gatewayTimeout(res);
          upstreamReq.destroy();
        });
      }
      try { handleUpstreamResponse(req, res, upstreamRes); }
      catch (error) { fail(res, error); upstreamReq.destroy(); }
    });

    upstreamReq.on('socket', (socket) => {
      if (!socket.connecting) return;
      const timer = setTimeout(() => { timedOut = true; gatewayTimeout(res); upstreamReq.destroy(); }, connectTimeoutMs);
      socket.once('connect', () => clearTimeout(timer));
      socket.once('close', () => clearTimeout(timer));
    });

    // Headers have a deadline of their own; non-SSE bodies also have an idle deadline.
    const headersTimer = setTimeout(() => {
      timedOut = true;
      upstreamReq.destroy();
      gatewayTimeout(res);
    }, headersTimeoutMs);

    upstreamReq.on('error', () => {
      clearTimeout(headersTimer);
      if (timedOut) return;
      if (res.headersSent) { res.destroy(); return; }
      const body = errorPage(target, slug, overlayOnError, 502, 'Bad Gateway');
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(body.length) });
      res.end(body);
    });

    res.on('close', () => { clearTimeout(headersTimer); upstreamReq.destroy(); });
    req.on('aborted', () => upstreamReq.destroy());

    req.pipe(upstreamReq);
  }

  const server = createServer((req, res) => {
    try {
      if (!hostGuard(req, proxyPort())) { res.writeHead(403).end(); req.resume(); return; }
      const urlPath = req.url ?? '/';
      if (urlPath === '/__maestro' || urlPath.startsWith('/__maestro/')) { local(req, res); return; }
      forward(req, res);
    } catch (error) { fail(res, error); }
  });
  server.on('error', (error) => log(`proxy listener ${target} failed: ${String(error)}`));
  server.on('clientError', (error, socket) => {
    log(`proxy client ${target} failed: ${String(error)}`);
    if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  server.once('close', () => local.close?.());

  server.on('upgrade', (req, socket: Socket, head: Buffer) => {
    try {
      const urlPath = req.url ?? '/';
      if (urlPath === '/__maestro' || urlPath.startsWith('/__maestro/')) { socket.destroy(); return; }
      if (!hostGuard(req, proxyPort())) { socket.destroy(); return; }
      const upstreamSocket = connect(target.port === '' ? 80 : Number(target.port), target.hostname);

      // Bounds the wait for the upstream's 101 handshake; an established
      // WebSocket remains open until either peer closes it.
      const handshakeTimer = setTimeout(() => {
        socket.destroy();
        upstreamSocket.destroy();
      }, headersTimeoutMs);
      upstreamSocket.once('data', () => clearTimeout(handshakeTimer));

      upstreamSocket.on('connect', () => {
        try {
          writeUpgradeRequest(upstreamSocket, req, target);
          if (head.length > 0) upstreamSocket.write(head);
          socket.pipe(upstreamSocket);
          upstreamSocket.pipe(socket);
        } catch (error) { log(`proxy upgrade ${target} failed: ${String(error)}`); upstreamSocket.destroy(); socket.destroy(); }
      });
      // Both sockets have allowHalfOpen behavior: the other side's FIN only
      // ends the readable half, so 'close' never fires on its own. Destroying
      // on 'end' as well as 'close'/'error' guarantees the other side follows.
      upstreamSocket.on('error', () => { clearTimeout(handshakeTimer); socket.destroy(); });
      upstreamSocket.on('end', () => upstreamSocket.destroy());
      upstreamSocket.on('close', () => { clearTimeout(handshakeTimer); socket.destroy(); });
      socket.on('error', () => { clearTimeout(handshakeTimer); upstreamSocket.destroy(); });
      socket.on('end', () => socket.destroy());
      socket.on('close', () => { clearTimeout(handshakeTimer); upstreamSocket.destroy(); });
    } catch (error) { log(`proxy upgrade ${target} failed: ${String(error)}`); socket.destroy(); }
  });

  return server;
}
