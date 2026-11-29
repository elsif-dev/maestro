import type { IncomingMessage, ServerResponse } from "node:http";
import { AnnotationInput, changedSince, enqueue, listAnnotations, setDone } from "../ux/annotations.ts";
import type { Store } from "../store/store.ts";
import type { LocalHandler } from "./proxy.ts";
import { liveOverlayScript } from "./live-overlay.ts";
import { checkNavigate, checkNavigated } from "./navigate.ts";

const MAX_BODY_BYTES = 64 * 1024;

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
}): LocalHandler & { close(): void; pendingEmittedCount(): number } {
  const clients = new Set<ServerResponse>();
  const navigateWaiters = new Map<string, (acked: boolean) => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastUpdated = 0;
  // Keyed by annotation id, so a row changing again at the same updated_at as a
  // previous poll (same millisecond) still gets re-broadcast once its content differs.
  // Only entries at the current cursor (updatedAt === lastUpdated) can ever be
  // re-fetched by the inclusive query, so entries left behind by an advancing
  // cursor are pruned immediately; the whole map is dropped once no client is
  // left to receive events, consistent with polling itself stopping then.
  const lastEmitted = new Map<string, { updatedAt: number; event: string }>();
  let closed = false;

  function stopPolling(): void {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }

  function poll(): void {
    if (closed || clients.size === 0) return;
    try {
      let maxSeen = lastUpdated;
      for (const annotation of changedSince({ store: o.store, checkout: o.checkout, after: lastUpdated, inclusive: true })) {
        const row = o.store.uxAnnotations.get(annotation.id);
        if (!row) continue;
        maxSeen = Math.max(maxSeen, row.updated_at);
        if (annotation.slug !== o.slug) continue;
        const event = JSON.stringify({ id: annotation.id, state: annotation.state, reply: annotation.reply, done: annotation.done, done_by: annotation.done_by });
        const previous = lastEmitted.get(annotation.id);
        if (previous?.event === event) continue;
        lastEmitted.set(annotation.id, { updatedAt: row.updated_at, event });
        for (const client of clients) {
          if (!client.destroyed) client.write(`data: ${event}\n\n`);
        }
      }
      if (maxSeen > lastUpdated) {
        lastUpdated = maxSeen;
        for (const [id, entry] of lastEmitted) {
          if (entry.updatedAt !== lastUpdated) lastEmitted.delete(id);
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
      if (clients.size === 0) {
        stopPolling();
        lastEmitted.clear();
      }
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
        if (closed) { if (!res.writableEnded) json(res, 503, { error: "proxy listener is closed" }); return; }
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
        if (closed) { if (!res.writableEnded) json(res, 503, { error: "proxy listener is closed" }); return; }
        if (!body || res.writableEnded) return;
        let raw: unknown;
        try { raw = JSON.parse(body.toString("utf8")); }
        catch { json(res, 400, { error: "invalid JSON" }); return; }
        if (path === "/__maestro/navigated") {
          const result = checkNavigated(raw);
          if ("status" in result) { json(res, 400, { error: "invalid navigation id" }); return; }
          const { id } = result;
          navigateWaiters.get(id)?.(true);
          res.writeHead(204).end();
          return;
        }
        const result = checkNavigate(raw, `http://${host}`, (id) => navigateWaiters.has(id));
        if ("status" in result) {
          json(res, result.status, { error: result.status === 409 ? "navigation already pending" : "invalid navigation" });
          return;
        }
        const { id, url } = result;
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
    const doneMatch = method === "POST" ? /^\/__maestro\/annotations\/([^/]+)\/done$/.exec(path) : null;
    if (doneMatch) {
      const host = req.headers.host;
      if (!host || req.headers.origin !== `http://${host}`) {
        json(res, 403, { error: "Origin must match proxy origin" });
        req.resume();
        return;
      }
      const id = doneMatch[1]!;
      void readBody(req, res).then((body) => {
        if (closed) { if (!res.writableEnded) json(res, 503, { error: "proxy listener is closed" }); return; }
        if (!body || res.writableEnded) return;
        let raw: unknown;
        try { raw = JSON.parse(body.toString("utf8")); }
        catch { json(res, 400, { error: "invalid JSON" }); return; }
        if (typeof raw !== "object" || raw === null || typeof (raw as { done?: unknown }).done !== "boolean") {
          json(res, 400, { error: "done must be a boolean" });
          return;
        }
        const row = o.store.uxAnnotations.get(id);
        if (!row || row.checkout !== o.checkout || row.slug !== o.slug) {
          json(res, 404, { error: "not found" });
          return;
        }
        const annotation = setDone({ store: o.store, checkout: o.checkout, id, done: (raw as { done: boolean }).done, now: o.now() });
        json(res, 200, annotation);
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

  const handler: LocalHandler & { close(): void; pendingEmittedCount(): number } = (req, res) => {
    try {
      if (closed) { json(res, 503, { error: "proxy listener is closed" }); return; }
      route(req, res);
    } catch (error) {
      fail(res, error);
    }
  };

  handler.close = () => {
    if (closed) return;
    closed = true;
    stopPolling();
    lastEmitted.clear();
    for (const settle of navigateWaiters.values()) settle(false);
    navigateWaiters.clear();
    for (const client of clients) client.end();
    clients.clear();
  };

  handler.pendingEmittedCount = () => lastEmitted.size;

  return handler;
}
