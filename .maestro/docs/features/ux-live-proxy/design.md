# Maestro UX live proxy: design

Status: approved 2026-10-21; implemented in PR #20 (the inbox-nudge clause follows in #22).
Builds on `docs/superpowers/specs/2026-10-20-maestro-ux-live-review-design.md` (mockup review),
`docs/superpowers/specs/2026-10-19-maestro-inbox-design.md` and feat/inbox-nudge (PR #15).

## Goal

`/maestro:ux-review` today reviews static mockups. The controller learns about
feedback only by blocking on `maestro ux wait` between rounds. This spec adds a
**live** path:

- The worktree reverse-proxies the project's running app.
- It injects an annotation overlay into the app's real DOM.
- Each annotation reaches the controller session while it works, as a queued
  live message that is ordered, deduplicated and acknowledged.
- The controller replies per annotation, and the overlay shows each one's state.

**Done means:**

- The automated tests below pass.
- A manual probe passes: proxy a Vite dev server, check that HMR still
  reloads through the proxy, annotate an element, see a Monitor-driven
  controller pick the annotation up, address it, and see the reply in the
  overlay.

## Decisions

| Topic | Decision |
|---|---|
| Delivery | A durable SQLite queue. An idle controller is woken by `maestro ux follow` under Claude Code's Monitor. A busy controller is reminded by the inbox-nudge controller hook. `ux_annotations` marks rows delivered. |
| Target | `--proxy <service>` resolves the worktree's assigned port. `--proxy <url>` accepts only localhost URLs. With one configured service and no argument, that service is the target. |
| CSP | Widen script and connection sources only where the policy restricts the overlay. Never strip the policy. Review mode only. |
| Capture | Element pick and region select. No screenshots in v1. |
| Flow | Slug-scoped. Annotations append to `.maestro/docs/ux/<slug>/feedback.jsonl` with `source: "live"`. The controller triages each one to `dev` or `ux-designer`. There are no rounds or snapshots in live mode. |

## Scope

| In | Out |
|---|---|
| HTTP reverse proxy to one localhost target per worktree | Non-localhost targets, TLS upstreams, several targets at once |
| WebSocket upgrade pass-through (HMR) | HTTP/2 upstreams |
| Overlay injection into HTML responses, CSP nonce patch | Screenshots, `getDisplayMedia`, DOM-to-canvas |
| Element pick, region select, route and viewport capture | Annotating inside cross-origin iframes |
| Durable queue, `ux_annotations`, `ux_address`, `ux follow` | Delivery via Claude Code cross-session messages or mux typing |
| Nudge-hook clause, added after feat/inbox-nudge merges | A provider API in nudge.ts |

## Components

### 1. Proxy process (`src/serve/proxy.ts`, `src/serve/lifecycle.ts`)

```
maestro serve --proxy [<service>|<url>] [--slug <slug>]
maestro serve --stop        # stops the docs server and the proxy
```

**Process and port.** The proxy is a separate detached process, `_proxy <root> <port> <target> <slug>`. It has its own record and log:

- Record: `.maestro/runs/serve/<branch>.proxy.json`, shaped as `ServeRecord` plus `target` and `slug`.
- Log: `<branch>.proxy.log`.

It reuses the docs server's lock, health and record pattern. Health is `GET /__maestro/health` → `{root, target}`. A healthy record with the same target is reused. A different target restarts the proxy. The port comes from `assignPorts` as service `maestro-proxy`, so it lands in `.env.worktree` as `MAESTRO_PROXY_PORT`. The docs server and mockup mode are unchanged.

**Target resolution** is a pure function in `src/serve/target.ts`, unit-tested on its own.

- A service name maps to the port that `assignPorts` already assigned for that service in this worktree. An unknown name is a `UsageError`.
- A URL must be `http:` with host `localhost`, `127.0.0.1` or `[::1]`. Anything else is a `UsageError`.
- No argument: if `services` has exactly one entry, that entry is the target. Otherwise it is a `UsageError` that lists the services.

**Request handling.** It uses `node:http` only.

- **Host guard.** Like the docs server, a request whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>` gets 403.
- **Reserved prefix.** Every path under `/__maestro/` is handled locally and never forwarded (see 3). Every other request is forwarded.
- **Forwarding.**
  - Method, path and query are kept.
  - Request headers are copied, except hop-by-hop headers (`connection`, `keep-alive`, `proxy-*`, `te`, `trailer`, `transfer-encoding`, `upgrade`, and anything named in `Connection`).
  - `Host` is set to the target's host:port. `X-Forwarded-Host`, `X-Forwarded-Proto: http` and `X-Forwarded-For` are added.
  - `Accept-Encoding` is set to `identity`.
  - Request bodies stream with `pipe`.
- **Responses.**
  - Status and headers are copied, minus hop-by-hop headers.
  - Non-HTML bodies stream through unbuffered, including chunked and SSE responses.
  - HTML responses go through injection (see 2).
- **Rewrites.**
  - A `Location` on the target origin becomes a relative or proxy-origin URL.
  - A `Domain=` attribute on `Set-Cookie` is dropped when it names the target host.
  - Other attributes are kept.
- **WebSockets.**
  - On `server.on('upgrade')`, the proxy opens a `net` connection to the target.
  - It writes the upgrade request line and headers, with `Host` rewritten and the upgrade headers kept.
  - Then it pipes the client socket and the upstream socket into each other.
  - An error on either side destroys both.
  - Upgrade requests under `/__maestro/` are refused.
- **Errors.** When the upstream can't be reached, the proxy returns 502 with a small HTML page that names the target. The page still includes the overlay, so the panel stays visible and the user can reload once the app is up.

### 2. HTML injection and CSP (`src/serve/inject.ts`)

These are pure functions, tested without sockets.

- **Which responses.** Injection applies only when the response `content-type` is `text/html`, the status is 2xx (or the proxy's own 502 page), and the method is not HEAD. Every other response passes through byte for byte.
- **Decoding.** The request asks for `identity`. If the upstream still sends `content-encoding` `gzip`, `deflate` or `br`, the body is decompressed with `node:zlib`. Any other encoding passes through without injection, and the proxy logs one line.
- **Injection.** `injectOverlay(html, nonce)` inserts `<script nonce="N" src="/__maestro/overlay.js" data-maestro-slug="S"></script>`. It goes before the last `</body>` (case-insensitive), or at the end of the document if there is none. The response drops `content-encoding` and sets `content-length` to the new byte length.
- **CSP.** `patchCsp(policy, nonce)` parses the directives on `;`.
  - **Script sources:** Widen `script-src` when present, or create it from `default-src` when that is the fallback. Widen `script-src-elem` too when present, since it governs script elements in preference to `script-src`. Without `script-src` or `default-src`, leave `script-src` absent: scripts are already unrestricted.
  - **Widening:** Replace a sole `'none'` with `'nonce-N'`. Otherwise append `'nonce-N'`, including with `'strict-dynamic'` or an existing nonce/hash. If the list has `'unsafe-inline'` and no `'strict-dynamic'`, nonce or hash, use `'self'` instead (unless already present), so adding a nonce does not disable the app's inline scripts.
  - **`connect-src`:** `'self'` is added when `connect-src` exists and lacks it. When there is no `connect-src` but `default-src` lacks `'self'`, a `connect-src` is created from `default-src`'s sources plus `'self'`.
  - **`style-src`:** the overlay uses only a constructable stylesheet inside its shadow root, so the policy is left alone.
  - **Everything else** is unchanged. A nonce also satisfies `'strict-dynamic'`, so that case needs no special handling.
  - **Where it applies:**
    - The `Content-Security-Policy` response header.
    - Each `<meta http-equiv="Content-Security-Policy" content="…">` in the HTML.
    - `Content-Security-Policy-Report-Only` is left as is.
- **Nonce.** 16 random bytes in base64, fresh for every response.
- **Documentation.** The ux-review skill and this spec state that the proxy changes the app's CSP in review mode only, and how. The app's own server and builds are never changed.

### 3. Reserved `/__maestro/` routes (on the proxy)

| Route | Purpose |
|---|---|
| `GET /__maestro/health` | `{root, target, slug}`; used by lifecycle |
| `GET /__maestro/overlay.js` | The live overlay bundle; `text/javascript`, `cache-control: no-store` |
| `POST /__maestro/annotations` | Create one annotation. JSON body, ≤ 64 KB. Requires `Origin` equal to the proxy origin. Returns `{id, seq, state}`. |
| `GET /__maestro/annotations?url=<path>` | This slug's annotations, optionally filtered to one route. Used by the panel on load. |
| `GET /__maestro/events` | SSE. Sends `{id, state, reply?}` whenever a row changes. |

The proxy process watches for state changes by polling the table every 500 ms with `WHERE updated_at > ?`, which avoids cross-process notification. A change sends one SSE event to every connected overlay.

### 4. Overlay (`src/serve/overlay.ts`, `src/serve/live-overlay.ts`)

The existing pattern is to serialize tested helpers into the page with `fn.toString()`. The live overlay is built the same way, as a string served from `/__maestro/overlay.js`. It reuses `buildSelector` and `escapeCssIdent` from `overlay.ts` unchanged, and adds these pure helpers, each unit-tested:

- **`describeElement(el)`** returns `{selector, snippet, box}`. The snippet is the trimmed `textContent` (≤ 200 chars). The box is `{x, y, w, h}` in page coordinates.
- **`elementsInRegion(rect, candidates)`** returns the top-level elements that intersect the rectangle, up to 10.
- **`annotationPayload(...)`** builds the POST body:

```
{ client_id, slug, kind: "element"|"region", url, title,
  viewport: {w, h, dpr, scrollX, scrollY},
  target: {selector, snippet, box} | {box, elements: [{selector, snippet}]},
  text }
```

**UI.** It lives in a closed shadow root on a host element `<maestro-annotate>`, so the app's CSS can't style it. The z-index sits above the app.

- A toolbar has **Pick**, **Region** and **Panel** buttons.
- **Pick** highlights the element under the cursor. A click (captured and swallowed) opens a note box.
- **Region** drags a rectangle, then opens the same note box.
- **Panel** lists this route's annotations, newest first. Each shows a state badge (`queued`, `delivered`, `addressed`), its text and the controller's reply. Hovering one re-resolves its selector and outlines the element. When the selector no longer matches, the item says so.
- **Retries.** A POST that fails is kept in memory and retried with the same `client_id` until it succeeds, so a retry is never stored twice.
- **Routing.** SPA route changes are picked up by patching `history.pushState` and `history.replaceState` and listening for `popstate`, so `url` is always the current one.

### 5. Queue (`src/ux/annotations.ts`, store migration)

The migration is appended to `src/store/migrations.ts`:

```sql
CREATE TABLE ux_annotations (
  id           TEXT PRIMARY KEY,          -- "a_" + 12 hex
  client_id    TEXT NOT NULL UNIQUE,
  checkout     TEXT NOT NULL,             -- realpath git toplevel of the worktree
  slug         TEXT NOT NULL,
  seq          INTEGER NOT NULL,          -- per checkout, 1-based, monotonic
  state        TEXT NOT NULL CHECK (state IN ('queued','delivered','addressed')),
  payload      TEXT NOT NULL,             -- JSON as posted (validated)
  reply        TEXT,
  created_at   INTEGER NOT NULL,
  delivered_at INTEGER,
  addressed_at INTEGER,
  reminded_at  INTEGER,
  updated_at   INTEGER NOT NULL,
  UNIQUE (checkout, seq));
CREATE INDEX ux_annotations_pending ON ux_annotations (checkout, state, seq);
```

**Functions.** They take `store`, `checkout` and `now`. `process.env` is never read.

- **`enqueue`**
  - In one `store.tx`, it inserts with `seq = max(seq)+1` for the checkout.
  - It returns the existing row when `client_id` already exists, which makes it idempotent.
  - It then appends to the slug's `feedback.jsonl`. The entry is `{at, page: url, text, selector?, snippet?, source: "live", annotation: id}`, so the existing reader keeps working.
  - A failed jsonl append is logged and does not roll back the row. The row is what guarantees delivery.
- **`takeQueued(store, checkout, {slug?})`** returns `queued` rows in `seq` order and moves them to `delivered` in the same transaction.
- **`address(store, checkout, id, reply)`** moves a `queued` or `delivered` row to `addressed` and stores `reply` (≤ 4 KB). Addressing a row that is already addressed overwrites its reply.
- **`list(store, checkout, {slug, url?})`** reads rows for the panel.
- **`pendingCount(store, checkout)`** counts `queued` rows whose `reminded_at` is null, then stamps them. The nudge hook uses it.

**Order and loss.**

- **Order** is `seq`.
- **Deduplication** is `client_id`.
- **Delivery** happens only through `takeQueued`, so nothing reaches the controller twice. A row stays `queued` until a tool call has returned it.
- **Restarts** of the proxy, the follower or the controller lose nothing. State lives in the main checkout's `maestro.db`.

### 6. Controller delivery

**MCP tools** (in `src/mcp/tools.ts`), each with a matching CLI command (`maestro ux annotations`, `maestro ux address`):

- **`ux_annotations({slug?})`** calls `takeQueued` for the controller's checkout. It returns each annotation's id, seq, url, viewport, target and text. The `text` and `snippet` fields are framed as untrusted data with `inbox/framing.ts`.
- **`ux_address({id, reply})`** marks one annotation addressed. The overlay shows the reply within about a second.

**`maestro ux follow <slug>`** wakes an idle controller. It is a long-running process.

- On start it prints one line for each `queued` row, oldest first.
- After that it polls every 1 s and prints one line per new `queued` row:

```
ux annotation #12 queued on /settings/profile: "Save button is misaligned" (call ux_annotations)
```

- It only reads. Delivery stays with `ux_annotations`, so lines that are printed but not acted on stay queued.
- It exits on SIGTERM.
- The skill starts it with Claude Code's Monitor tool. On other harnesses the skill falls back to calling `ux_annotations` between tasks.

**Nudge clause.** This is added after feat/inbox-nudge merges.

- `pendingReminder(store, {kind:"controller"}, {checkout, …})` also calls `pendingCount`.
- When the count is above zero, it adds the sentence `N new UI annotations; call the maestro \`ux_annotations\` tool.`
- The imports stay light: `store` and `config/checkout` only.
- If inbox-nudge has not merged when this branch is ready, this part is a separate follow-up commit on top of it. The rest does not depend on it.

### 7. Skill and agents

`plugin/skills/ux-review/SKILL.md` gains a **Live review** section for `/maestro:ux-review <slug> --live [service|url]`:

1. Call `ux_init` if the slug folder doesn't exist.
2. Start the app on its assigned port (the `ports` skill), then call `maestro serve --proxy <service> --slug <slug>`.
3. Give the user `http://127.0.0.1:<MAESTRO_PROXY_PORT>/`.
4. Start `maestro ux follow <slug>` under Monitor.
5. On each wake, call `ux_annotations`. Triage each annotation:
   - **Code or style changes** go to `dev`, with the annotation's url, selector, snippet, box, viewport and text verbatim, and `tier` omitted. The app hot-reloads through the proxy.
   - **Design questions** go to `ux-designer` in `mode: revise` against the slug's mockups when they exist.
   - **Anything else** is answered directly.
6. After each fix lands, call `ux_address` with a one-line reply.
7. Explain the CSP note: the proxy changes the app's CSP in review mode only, and what it changes.
8. When the user is done, stop the follower and call `maestro serve --stop`.

**Agent briefs.** The `ux-designer` and `dev` role briefs say that a live annotation names a real DOM element and route, and that the selector may be fragile. Agents should locate the element by snippet and route when the selector fails.


## Error handling

- **Target down at start:** `maestro serve --proxy` still starts, and pages show the 502 page with the overlay.
- **Bad target argument:** a `UsageError` before anything is spawned.
- **Malformed annotation POST:**
  - Wrong origin: 403.
  - Invalid body: 400 with the zod error path.
  - Over 64 KB: 413.
- **jsonl append failure:** logged. The queue row stands.
- **WebSocket errors:** both sockets are destroyed. The app's HMR client reconnects by its own logic.

## Testing (test first)

The tests never use a real browser, model CLI or mux. The proxy tests start `node:http` fixture servers on port 0.

- **`target.ts`:**
  - A service resolves to its assigned port.
  - An unknown service is an error.
  - Localhost URLs are accepted.
  - `http://example.com`, `https:` and `127.0.0.2` are refused.
  - No argument with exactly one service picks it; with zero or several services it is an error.
- **`inject.ts`:**
  - Inserts before `</body>` and `</BODY >`, and at the end when there is none.
  - Uses only the last `</body>`.
  - Fixes the byte length with multibyte content.
- **`patchCsp`:**
  - Covers `script-src` present, a `default-src`-only policy, `strict-dynamic`, `connect-src` with and without `'self'`, and the meta-tag rewrite.
  - Leaves Report-Only untouched.
- **Proxy integration:**
  - GET, POST and PUT bodies echo.
  - Headers pass both ways, and hop-by-hop headers are stripped.
  - A chunked streaming response arrives incrementally, checked by reading the first chunk before the upstream ends.
  - SSE passes through.
  - A 302 to the target origin is rewritten.
  - A `Set-Cookie` `Domain` is dropped.
  - A gzip HTML upstream is injected and decoded, and a gzip non-HTML response passes through intact.
  - CSP header patched.
  - HEAD is not injected.
  - `/__maestro/overlay.js` is served and never forwarded.
  - A WebSocket upgrade echoes, using a raw-socket fixture with no ws library.
  - A wrong `Host` gets 403.
  - An upstream down gets 502 with the overlay.
- **Annotation routes:**
  - The POST validates, enforces origin and size, and is idempotent by `client_id`.
  - The GET filters by url.
  - The SSE stream emits on `address`.
- **`annotations.ts`:**
  - Seq is monotonic per checkout.
  - Dedupe works.
  - `takeQueued` moves rows to delivered and only once.
  - Address and reply work.
  - `pendingCount` stamps.
  - The jsonl entry shape is readable by `ux/feedback.ts` `pending()`.
- **Overlay helpers:** `describeElement`, `elementsInRegion` and `annotationPayload` are tested with fake element objects, as `buildSelector` is today.
- **Lifecycle:**
  - The record is reused for the same target and replaced for a new one.
  - `serve --stop` stops both processes, tested with a stubbed spawn as existing lifecycle tests do.
- **`ux follow`:** prints the backlog, then new rows, using an injected clock and poll, and never changes state.
- **MCP:** `ux_annotations` frames its output and marks rows delivered, and `ux_address` round-trips.
- **Migration:** the new id is appended and existing ids are unchanged.
