const NAVIGATE_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** A single `/` not followed by another `/` or `\` — i.e. a same-origin path, not a protocol-relative or backslash-disguised host switch, and not a bare relative form like `docs/a.md`, `?x=1` or `#frag`. */
const SAME_ORIGIN_PATH_RE = /^\/(?!\/|\\)/;
const ABSOLUTE_HTTP_RE = /^https?:\/\//i;

/**
 * A same-origin path (`/...`) or a same-origin absolute `http(s)` URL; every
 * other form — a different scheme or origin, a protocol-relative
 * (`//evil.test/p`) or backslash-disguised (`/\evil.test/p`) host switch, or
 * a bare relative form (`docs/a.md`, `?x=1`, `#frag`) that would silently
 * resolve against the server's own base — is rejected before the
 * parse-and-compare origin check even runs.
 */
export function validNavigateUrl(url: unknown, expectedOrigin: string): url is string {
  if (typeof url !== 'string' || url.length === 0) return false;
  if (!SAME_ORIGIN_PATH_RE.test(url) && !ABSOLUTE_HTTP_RE.test(url)) return false;
  let parsed: URL;
  try { parsed = new URL(url, expectedOrigin); } catch { return false; }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === expectedOrigin;
}

function navigateId(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || !('id' in body)) return undefined;
  const id = body.id;
  return typeof id === 'string' && NAVIGATE_ID.test(id) ? id : undefined;
}

export function checkNavigate(body: unknown, origin: string, isPending: (id: string) => boolean): { status: 400 } | { status: 409 } | { id: string; url: string } {
  const id = navigateId(body);
  if (!id || !body || typeof body !== 'object' || !('url' in body) || !validNavigateUrl(body.url, origin)) return { status: 400 };
  if (isPending(id)) return { status: 409 };
  return { id, url: body.url };
}

export function checkNavigated(body: unknown): { status: 400 } | { id: string } {
  const id = navigateId(body);
  return id ? { id } : { status: 400 };
}
