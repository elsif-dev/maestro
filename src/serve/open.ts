import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { UsageError, type Ctx } from '../dispatch/launch.ts';
import { findMainCheckout } from '../config/checkout.ts';
import { git } from '../worktree/worktree.ts';
import { refFor } from '../feature/surface.ts';
import { findProxy, serve, serveProxy } from './lifecycle.ts';
import { isUxSlug, refToUrlPath, resolvePathToUrlPath, type DocKind } from './doc-url.ts';
import type { Opener } from './opener.ts';

export type OpenTarget =
  | { path: string }
  | { url: string }
  | { ref?: string; kind: DocKind; file?: string; version?: 'current' | `v${number}` | 'reference' }
  | { app: { service?: string; port?: number; path?: string; slug?: string } };

export type OpenDeps = { ctx: Ctx; cwd: string; opener: Opener; hasDisplay: boolean; navigateTimeoutMs?: number };

/** A standalone task's `key` field, `tasks/T<n>-<slug>` — the same id/slug shapes `src/feature/ref.ts` and `src/feature/tracker.ts` produce. */
const TASK_KEY_RE = /^tasks\/(T[1-9]\d*)-[a-z0-9][a-z0-9-]*$/i;
/** A PRD feature's `key` field, `<prd>/F<n>-<slug>`. */
const FEATURE_KEY_RE = /^([^\s/]+)\/(F[1-9]\d*)-[a-z0-9][a-z0-9-]*$/i;

/** Rewrites a `FeatureRef.key`-shaped ref (`tasks/T<n>-<slug>`, `<prd>/F<n>-<slug>`) to the space-separated form `refFor` already accepts; anything else passes through unchanged. */
function normalizeFeatureKey(ref: string): string {
  const task = TASK_KEY_RE.exec(ref);
  if (task) return `tasks ${task[1]}`;
  const feature = FEATURE_KEY_RE.exec(ref);
  if (feature) return `${feature[1]} ${feature[2]}`;
  return ref;
}

export type OpenResult = { url: string; opened: boolean; via?: 'tab' | 'browser'; reason?: string };

async function navigateTab(serverBase: string, fullUrl: string, timeoutMs: number): Promise<boolean> {
  const id = randomUUID();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${serverBase}/__maestro/navigate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: serverBase },
      body: JSON.stringify({ url: fullUrl, id }),
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return !!body && typeof body === 'object' && (body as Record<string, unknown>).acked === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function openPage(deps: OpenDeps, target: OpenTarget): Promise<OpenResult> {
  const { ctx, cwd } = deps;
  let serverBase: string | undefined;
  let fullUrl: string;

  if ('path' in target) {
    const root = realpathSync(git(cwd, ctx.env, 'rev-parse', '--show-toplevel'));
    const main = realpathSync(findMainCheckout(root));
    const served = await serve(ctx, { cwd });
    const urlPath = resolvePathToUrlPath(root, main, ctx.cfg.docs_paths, target.path);
    if (!urlPath) throw new UsageError(`cannot resolve path: ${target.path}`);
    serverBase = served.url;
    fullUrl = served.url + urlPath;
  } else if ('kind' in target) {
    const root = realpathSync(git(cwd, ctx.env, 'rev-parse', '--show-toplevel'));
    if ((target.kind === 'ux' || target.kind === 'mockup') && target.ref !== undefined && isUxSlug(root, target.ref)) {
      if (!target.ref) throw new UsageError(`ref is required for kind: ${target.kind}`);
      const urlPath = refToUrlPath(root, target.ref, target.kind, { file: target.file, version: target.version });
      if (!urlPath) throw new UsageError(`cannot resolve ${target.kind} ref: ${target.ref}`);
      const proxy = await findProxy(ctx, { cwd, slug: target.ref });
      if (proxy) {
        serverBase = proxy.url;
        fullUrl = proxy.url + urlPath;
      } else {
        const served = await serve(ctx, { cwd });
        serverBase = served.url;
        fullUrl = served.url + urlPath;
      }
    } else if (target.kind === 'mockup' && target.ref === undefined) {
      throw new UsageError('ref is required for kind: mockup');
    } else {
      let featureRef;
      try { featureRef = await refFor(cwd, ctx.env, target.ref !== undefined ? normalizeFeatureKey(target.ref) : undefined); }
      catch { throw new UsageError(`cannot resolve ${target.kind} ref: ${target.ref ?? '(current branch)'}`); }
      const urlPath = refToUrlPath(root, featureRef, target.kind, { file: target.file, version: target.version });
      if (!urlPath) throw new UsageError(`cannot resolve ${target.kind} ref: ${target.ref ?? featureRef.key}`);
      const served = await serve(ctx, { cwd });
      serverBase = served.url;
      fullUrl = served.url + urlPath;
    }
  } else if ('app' in target) {
    const app = target.app;
    if ((app.service === undefined) === (app.port === undefined)) throw new UsageError('app target requires exactly one of service or port');
    const path = app.path ?? '/';
    if (!/^\/(?![/\\])/.test(path) || path.includes('\\')) throw new UsageError(`app path must start with / and contain no backslashes: ${path}`);
    const slug = app.slug ?? app.service ?? 'app';
    const targetArg = app.port !== undefined ? `http://127.0.0.1:${app.port}/` : app.service!;
    const proxied = await serveProxy(ctx, { cwd, target: targetArg, slug });
    serverBase = proxied.url;
    fullUrl = proxied.url + path;
  } else {
    let parsed: URL;
    try { parsed = new URL(target.url); } catch { throw new UsageError(`invalid URL: ${target.url}`); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new UsageError(`unsupported URL scheme: ${target.url}`);
    fullUrl = target.url;
    if (['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
      const served = await serve(ctx, { cwd });
      if (parsed.origin === new URL(served.url).origin) {
        serverBase = served.url;
      } else {
        const match = /^\/ux\/([^/]+)\//.exec(parsed.pathname);
        if (match) {
          const proxy = await findProxy(ctx, { cwd, slug: match[1]! });
          if (proxy && proxy.url === parsed.origin) serverBase = proxy.url;
        }
      }
    }
  }

  if (ctx.cfg.open === false) return { url: fullUrl, opened: false, reason: 'auto-open disabled' };

  if (serverBase && await navigateTab(serverBase, fullUrl, deps.navigateTimeoutMs ?? 3000)) return { url: fullUrl, opened: true, via: 'tab' };

  if (!deps.hasDisplay) return { url: fullUrl, opened: false, reason: 'no display' };

  try {
    if (await deps.opener(fullUrl)) return { url: fullUrl, opened: true, via: 'browser' };
    return { url: fullUrl, opened: false, reason: 'opener failed' };
  } catch {
    return { url: fullUrl, opened: false, reason: 'opener failed' };
  }
}
