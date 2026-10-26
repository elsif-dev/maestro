import type { IncomingMessage, ServerResponse } from "node:http";
import { AnnotationInput, changedSince, enqueue, listAnnotations } from "../ux/annotations.ts";
import type { Store } from "../store/store.ts";
import type { LocalHandler } from "./proxy.ts";
import { liveOverlayScript } from "./live-overlay.ts";

const MAX_BODY_BYTES = 64 * 1024;
const NAVIGATE_ID = /^[A-Za-z0-9_-]{8,64}$/;

function validNavigateUrl(value: unknown, origin: string): value is string {
  if (typeof value !== "string") return false;
  if (value.startsWith("/") && !value.startsWith("//") && !value.includes("\\")) return true;
  try {
    const target = new URL(value);
    return (target.protocol === "http:" || target.protocol === "https:") && target.origin === origin;
  } catch { return false; }
}

export function createLocalHandler(o: {
  store: Store;
  root: string;
  checkout: string;
  slug: string;
  target: URL;
  now: () => number;
  pollMs?: number;
  navigateAckTimeoutMs?: number;
  log: (line: string) => void;
}): LocalHandler & { close(): void } {
  const clients = new Set<ServerResponse>();
  const navigateWaiters = new Map<string, (acked: boolean) => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastUpdated = 0;
  let closed = false;

  function stopPolling(): void {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }

  function poll(): void {
    if (closed || clients.size === 0) return;
    try {
      for (const annotation of changedSince({ store: o.store, checkout: o.checkout, after: lastUpdated })) {
        const row = o.store.uxAnnotations.get(annotation.id);
        if (!row) continue;
        lastUpdated = Math.max(lastUpdated, row.updated_at);
        if (annotation.slug !== o.slug) continue;
        const event = JSON.stringify({ id: annotation.id, state: annotation.state, reply: annotation.reply });
        for (const client of clients) {
          if (!client.destroyed) client.write(`data: ${event}\n\n`);
        }
      }
    } catch (error) {
      o.log(`could not poll UX annotations: ${(error as Error).message}`);
    }
  }

  function addClient(res: ServerResponse): void {
    clients.add(res);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.flushHeaders();
    res.write(": connected\n\n");
    res.on("close", () => {
      clients.delete(res);
      if (clients.size === 0) stopPolling();
    });
    if (timer === undefined) timer = setInterval(poll, o.pollMs ?? 500);
  }

  function json(res: ServerResponse, status: number, body: unknown): void {
    const data = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) });
    res.end(data);
  }

  function readBody(req: IncomingMessage, res: ServerResponse): Promise<Buffer | undefined> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let tooLarge = false;
      let ended = false;
      let settled = false;
      const cleanup = () => {
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        req.off("aborted", onAborted);
        req.off("close", onClose);
      };
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onData = (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          tooLarge = true;
          chunks.length = 0;
        } else if (!tooLarge) chunks.push(chunk);
      };
      const onEnd = () => {
        ended = true;
        settle(() => {
          if (tooLarge) {
            json(res, 413, { error: "annotation body exceeds 64 KB" });
            resolve(undefined);
          } else resolve(Buffer.concat(chunks));
        });
      };
      const onError = (error: Error) => settle(() => reject(error));
      const interrupted = () => Object.assign(new Error("annotation request ended before its body completed"), { name: "AbortError" });
      const onAborted = () => settle(() => reject(interrupted()));
      const onClose = () => {
        if (!ended) settle(() => reject(interrupted()));
      };
      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      req.on("aborted", onAborted);
      req.on("close", onClose);
    });
  }

  function fail(res: ServerResponse, error: unknown): void {
    o.log(`proxy local route failed: ${(error as Error).message}`);
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.destroy();
    else json(res, 500, { error: "internal server error" });
  }

  function route(req: IncomingMessage, res: ServerResponse): void {
    const requestUrl = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    const path = requestUrl.pathname;

    if (method === "GET" && path === "/__maestro/health") {
      json(res, 200, { root: o.root, target: o.target.toString(), slug: o.slug, pid: process.pid });
      return;
    }
    if (method === "GET" && path === "/__maestro/overlay.js") {
      const script = liveOverlayScript();
      res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store", "content-length": Buffer.byteLength(script) });
      res.end(script);
      return;
    }
    if (method === "POST" && path === "/__maestro/annotations") {
      const host = req.headers.host;
      if (!host || req.headers.origin !== `http://${host}`) {
        json(res, 403, { error: "Origin must match proxy origin" });
        req.resume();
        return;
      }
      void readBody(req, res).then((body) => {
        if (!body || res.writableEnded) return;
        let raw: unknown;
        try { raw = JSON.parse(body.toString("utf8")); }
        catch { json(res, 400, { error: "invalid JSON", path: [] }); return; }
        const parsed = AnnotationInput.safeParse(raw);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          json(res, 400, { error: issue?.message ?? "invalid annotation", path: issue?.path ?? [] });
          return;
        }
        const annotation = enqueue({
          store: o.store, root: o.root, checkout: o.checkout,
          input: parsed.data, now: o.now(), log: o.log,
        });
        json(res, 200, { id: annotation.id, seq: annotation.seq, state: annotation.state });
      }).catch((error: unknown) => {
        if (req.aborted || (error instanceof Error && error.name === "AbortError") || res.destroyed) {
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }
        fail(res, error);
      });
      return;
    }
    if (method === "POST" && (path === "/__maestro/navigate" || path === "/__maestro/navigated")) {
      const host = req.headers.host;
      if (!host || req.headers.origin !== `http://${host}`) {
        json(res, 403, { error: "Origin must match proxy origin" });
        req.resume();
        return;
      }
      void readBody(req, res).then((body) => {
        if (!body || res.writableEnded) return;
        let raw: unknown;
        try { raw = JSON.parse(body.toString("utf8")); }
        catch { json(res, 400, { error: "invalid JSON" }); return; }
        if (!raw || typeof raw !== "object" || !("id" in raw) || typeof raw.id !== "string" || !NAVIGATE_ID.test(raw.id)) {
          json(res, 400, { error: "invalid navigation id" });
          return;
        }
        const id = raw.id;
        if (path === "/__maestro/navigated") {
          navigateWaiters.get(id)?.(true);
          res.writeHead(204).end();
          return;
        }
        if (!("url" in raw) || !validNavigateUrl(raw.url, `http://${host}`) || navigateWaiters.has(id)) {
          json(res, 400, { error: "invalid navigation" });
          return;
        }
        const url = raw.url;
        const timeout = setTimeout(() => navigateWaiters.get(id)?.(false), o.navigateAckTimeoutMs ?? 1500);
        navigateWaiters.set(id, (acked) => {
          clearTimeout(timeout);
          navigateWaiters.delete(id);
          if (!res.destroyed && !res.writableEnded) json(res, 200, { acked });
        });
        const event = `event: navigate\ndata: ${JSON.stringify({ id, url })}\n\n`;
        for (const client of clients) if (!client.destroyed) client.write(event);
      }).catch((error: unknown) => {
        if (req.aborted || (error instanceof Error && error.name === "AbortError") || res.destroyed) {
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }
        fail(res, error);
      });
      return;
    }
    if (method === "GET" && path === "/__maestro/annotations") {
      json(res, 200, listAnnotations({
        store: o.store, checkout: o.checkout, slug: o.slug,
        url: requestUrl.searchParams.get("url") ?? undefined,
      }));
      return;
    }
    if (method === "GET" && path === "/__maestro/events") {
      addClient(res);
      return;
    }
    if (path === "/__maestro" || path.startsWith("/__maestro/")) {
      json(res, 404, { error: "not found" });
      return;
    }
    json(res, 404, { error: "not found" });
  }

  const handler: LocalHandler & { close(): void } = (req, res) => {
    try {
      route(req, res);
    } catch (error) {
      fail(res, error);
    }
  };

  handler.close = () => {
    if (closed) return;
    closed = true;
    stopPolling();
    for (const settle of navigateWaiters.values()) settle(false);
    for (const client of clients) client.end();
    clients.clear();
  };

  return handler;
}
