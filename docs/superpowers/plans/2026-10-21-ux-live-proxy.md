# UX Live Proxy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reverse-proxy the worktree's running app and inject an annotation overlay into it. Stream each annotation to the controller through a durable, acknowledged queue.

**Architecture:**
- A separate detached `_proxy` process (`node:http`) on `MAESTRO_PROXY_PORT` forwards everything except `/__maestro/*`.
- It patches HTML responses (overlay script plus CSP nonce) and pipes WebSocket upgrades.
- Annotations go into a `ux_annotations` table in the main `maestro.db`, and are also appended to `feedback.jsonl`.
- The controller is woken by `maestro ux follow` (Monitor) and takes the annotations with `ux_annotations`. It replies with `ux_address`, and the overlay sees the reply over SSE.

**Tech Stack:** Node ≥24.16, erasable TypeScript, `node:http`, `node:net`, `node:zlib`, `node:sqlite` via the existing store, zod, `node:test`.

**Spec:** `docs/superpowers/specs/2026-10-21-maestro-ux-live-proxy-design.md`

## Global Constraints

- Node `>=24.16`, ESM.
- Erasable TS only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- No new dependencies. Runtime dependencies are only `yaml`, `zod` and `@modelcontextprotocol/server`.
- Only `src/config/` and `src/runner/` read `process.env`. Everything else takes `env`, a clock or `now` as arguments.
- Migrations are append-only `{ id, sql }` entries. The new id is `2026-10-21-ux-annotations`.
- Tests never call a real model CLI, mux or browser. Proxy tests use `node:http` and `node:net` fixtures on port 0.
- Upstream targets are localhost only: `localhost`, `127.0.0.1` or `[::1]`, over `http:`.
- The reserved prefix `/__maestro/` is never forwarded.
- Limits:
  - Annotation POST body ≤ 64 KB (else 413).
  - Reply ≤ 4 KB.
  - Snippet ≤ 200 chars.
  - Region elements ≤ 10.
- Polling intervals: SSE state poll 500 ms; `ux follow` poll 1 s.
- Test files live under `test/<area>/<name>.test.ts`. Iterate on single files; the full suite runs with `npm run test:quiet`.

## Execution order

- **Wave A**, in parallel: Task 1, Task 3, Task 4.
- **Wave B:** Task 2 (needs 1), Task 5 (needs 4), Task 7 (needs the 2 types).
- **Wave C:** Task 6 (needs 2, 5, 7), Task 9 (needs 2).
- **Wave D:** Task 8 (needs 3, 5, 6), then Task 10.
- **Last:** Task 11, only after feat/inbox-nudge is on main.

## Review Focus

1. **An upstream that closes mid-stream or resets.** The proxy must end the client response or destroy the socket, never hang or crash the process. Test in Task 5.
2. **A client that aborts a large streaming download.** The upstream request must be destroyed, with no leaked sockets. Test in Task 5.
3. **HTML whose `content-type` has a charset parameter and uppercase (`Text/HTML; charset=UTF-8`).** It must still be injected. Test in Task 4 (`isInjectable`).
4. **A slug folder that doesn't exist or is a symlink when an annotation is POSTed.** The row is still queued, the jsonl append is skipped and logged, and the response is 200. Test in Task 2.
5. **Two overlays POSTing the same `client_id` at the same time.** Exactly one row is stored, and both get the same `{id, seq}`. Test in Task 2 (a sequential double `enqueue` is enough, since the UNIQUE constraint plus a lookup inside the tx covers the race).

---

### Task 1: Migration and store namespace

**Files:**
- Modify: `src/store/migrations.ts` (append), `src/store/store.ts` (Store interface and types), `src/store/sqlite.ts` (implementation)
- Test: `test/store/ux-annotations.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type UxAnnotationState = "queued" | "delivered" | "addressed";
  type UxAnnotationRow = { id: string; client_id: string; checkout: string; slug: string; seq: number; state: UxAnnotationState; payload: string; reply: string | null; created_at: number; delivered_at: number | null; addressed_at: number | null; reminded_at: number | null; updated_at: number };
  Store.uxAnnotations: {
    insert(r: Omit<UxAnnotationRow, "seq">): UxAnnotationRow;          // assigns seq = max+1 per checkout inside store.tx; returns existing row on client_id conflict
    byClientId(clientId: string): UxAnnotationRow | undefined;
    get(id: string): UxAnnotationRow | undefined;
    list(f: { checkout: string; slug?: string; states?: UxAnnotationState[]; updatedAfter?: number }): UxAnnotationRow[]; // ordered by seq
    cas(id: string, fromStates: UxAnnotationState[], set: Partial<UxAnnotationRow>): boolean;
    stampReminded(checkout: string, at: number): number;              // sets reminded_at on queued rows with reminded_at NULL; returns count stamped
  }
  ```

- [ ] **Step 1: Write the failing tests.** Use an in-memory `openStore(":memory:")`, as other store tests do.
  - `insert assigns seq 1,2,3 per checkout and independently across checkouts`
  - `insert with an existing client_id returns the original row unchanged`
  - `list orders by seq and filters by slug, states, updatedAfter`
  - `cas moves queued→delivered once; a second cas from queued returns false`
  - `stampReminded stamps only queued rows with null reminded_at and returns 2 then 0`
  - `migration id 2026-10-21-ux-annotations is last and earlier ids are unchanged`: compare against a snapshot of the current id list.
- [ ] **Step 2:** Run `node --test test/store/ux-annotations.test.ts`. Expected: FAIL (`uxAnnotations` is undefined).
- [ ] **Step 3: Append the migration.** Use the spec's SQL verbatim (table plus `ux_annotations_pending` index). Implement the namespace in `sqlite.ts` next to `ports`/`tasks`.
- [ ] **Step 4:** Run the test file. Expected: PASS. Then run `npm run typecheck`.
- [ ] **Step 5: Commit** with the message `store: ux_annotations table`.

### Task 2: Annotation queue module

**Files:**
- Create: `src/ux/annotations.ts`
- Test: `test/ux/annotations.test.ts`

**Interfaces:**
- Consumes: `Store.uxAnnotations` (Task 1), `uxPaths`, `assertSafeUxDir` (`src/ux/paths.ts`), `pending` (`src/ux/feedback.ts`, test only).
- Produces:
  ```ts
  const AnnotationInput: z.ZodType<AnnotationInput>;  // the spec §4 payload: client_id (1..64 chars), slug, kind, url, title, viewport, target, text (1..8000)
  type Annotation = { id: string; seq: number; state: UxAnnotationState; slug: string; url: string; kind: "element"|"region"; title: string; viewport: {...}; target: {...}; text: string; reply: string | null; created_at: number };
  function enqueue(o: { store: Store; root: string; checkout: string; input: AnnotationInput; now: number; log?: (line: string) => void }): Annotation;
  function takeQueued(o: { store: Store; checkout: string; slug?: string; now: number }): Annotation[];
  function address(o: { store: Store; checkout: string; id: string; reply: string; now: number }): Annotation;   // throws UxError for unknown id / other checkout / reply > 4096
  function listAnnotations(o: { store: Store; checkout: string; slug: string; url?: string }): Annotation[];
  function changedSince(o: { store: Store; checkout: string; after: number }): Annotation[];
  function pendingCount(o: { store: Store; checkout: string; now: number }): number;  // stamps reminded_at
  ```

- [ ] **Step 1: Write the failing tests.**
  - `enqueue twice with the same client_id returns the same id and seq, and the jsonl has one line`
  - `enqueue appends {at, page:url, text, selector, snippet, source:"live", annotation:id} readable by ux/feedback pending()`
  - `enqueue with a missing or symlinked slug dir still queues and logs one line`. This is Review Focus 4.
  - `takeQueued returns seq order, marks delivered; second call returns []`
  - `address sets reply and state addressed; re-address overwrites reply; unknown id throws UxError`
  - `address rejects reply longer than 4096`
  - `AnnotationInput rejects missing text, text > 8000, snippet > 200, region elements > 10`
  - `pendingCount returns 2 then 0 until a new enqueue`
- [ ] **Step 2:** Run `node --test test/ux/annotations.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the module.**
  - Ids are `"a_" + randomBytes(6).toString("hex")`.
  - `enqueue` appends to jsonl only when the row is new. It calls `assertSafeUxDir` first and on `UxError` calls `log` and skips the append.
- [ ] **Step 4:** Run the test file. Expected: PASS.
- [ ] **Step 5: Commit** with the message `ux: annotation queue`.

### Task 3: Proxy target resolution

**Files:**
- Create: `src/serve/target.ts`
- Test: `test/serve/target.test.ts`

**Interfaces:**
- Produces: `function resolveTarget(arg: string | undefined, o: { services: Record<string, number>; assigned: Record<string, number> }): URL` throws `UsageError` (from `src/dispatch/launch.ts`). `services` comes from config; `assigned` is the worktree's `PortsResult.ports`.

- [ ] **Step 1: Write the failing tests.**
  - `service name maps to assigned port → http://127.0.0.1:<port>/`
  - `unknown service throws and lists configured services`
  - `http://localhost:5173, http://127.0.0.1:3000/app, http://[::1]:8080 are accepted`
  - `http://example.com, https://localhost:1, http://127.0.0.2:1, ftp://localhost refused`
  - `no argument with exactly one service picks it; with zero or two throws listing services`
- [ ] **Step 2:** Run `node --test test/serve/target.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** An argument containing `://` is treated as a URL; anything else is a service name.
- [ ] **Step 4:** Run the test file. Expected: PASS.
- [ ] **Step 5: Commit** with the message `serve: proxy target resolution`.

### Task 4: HTML injection and CSP patching

**Files:**
- Create: `src/serve/inject.ts`
- Test: `test/serve/inject.test.ts`

**Interfaces:**
- Produces:
  ```ts
  function isInjectable(o: { method: string; status: number; contentType: string | undefined }): boolean;
  function injectOverlay(html: string, o: { nonce: string; slug: string }): string;   // also rewrites <meta http-equiv=CSP> content via patchCsp
  function patchCsp(policy: string, nonce: string): string;
  function newNonce(): string;   // 16 random bytes, base64
  function decodeBody(body: Buffer, encoding: string | undefined): Buffer | undefined;  // identity/gzip/x-gzip/deflate/br; undefined = unknown encoding
  ```

- [ ] **Step 1: Write the failing tests.**
  - `isInjectable: GET 200 "Text/HTML; charset=UTF-8" true; HEAD false; 304 false; application/json false; undefined false`. This is Review Focus 3.
  - `injectOverlay inserts <script nonce="N" src="/__maestro/overlay.js" data-maestro-slug="s"></script> before the last </BODY >`
  - `injectOverlay appends at end when there is no </body>`
  - `injectOverlay patches meta http-equiv content-security-policy (any case) and leaves other metas`
  - `patchCsp appends 'nonce-N' to script-src`
  - `patchCsp derives script-src from default-src when absent`
  - `patchCsp keeps 'strict-dynamic' and adds nonce`
  - `patchCsp adds 'self' to connect-src only when missing; derives connect-src from default-src lacking 'self'`
  - `patchCsp leaves other directives byte-identical`
  - `decodeBody round-trips gzip, deflate, br; returns undefined for "compress"`
- [ ] **Step 2:** Run `node --test test/serve/inject.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Escape the slug for an attribute with `escapeHtml` from `src/serve/page.ts`.
- [ ] **Step 4:** Run the test file. Expected: PASS.
- [ ] **Step 5: Commit** with the message `serve: overlay injection and CSP nonce patch`.

### Task 5: Forwarding proxy

**Files:**
- Create: `src/serve/proxy.ts`
- Test: `test/serve/proxy.test.ts`, plus a fixture helper `test/helpers/upstream.ts`, a configurable `node:http` server on port 0 that has an `upgrade` echo

**Interfaces:**
- Consumes: Task 4 functions.
- Produces:
  ```ts
  type LocalHandler = (req: IncomingMessage, res: ServerResponse) => void;   // handles /__maestro/* (Task 6 supplies it)
  function createProxyServer(o: { target: URL; slug: string; local: LocalHandler; overlayOnError?: boolean }): Server;
  ```
  The server must already be listening before the host guard can know its port. It reads `server.address()` as `server.ts` does.

- [ ] **Step 1: Write the failing tests.** Each test starts an upstream fixture and the proxy on port 0.
  - `GET/POST/PUT forward method, path, query, body; X-Forwarded-Host/Proto/For set; Host is target`
  - `hop-by-hop headers stripped both ways, including names listed in Connection`
  - `chunked response: client receives first chunk before upstream ends`
  - `SSE text/event-stream passes through unbuffered`
  - `302 Location http://127.0.0.1:<upstream>/x becomes /x; foreign Location untouched`
  - `Set-Cookie Domain=127.0.0.1 dropped; other attributes kept`
  - `HTML response injected with nonce matching patched CSP header; content-length correct; no content-encoding`
  - `gzip HTML upstream decoded and injected; gzip image passes byte-identical`
  - `HEAD HTML not injected`
  - `/__maestro/anything goes to local handler and never reaches upstream`
  - `WebSocket upgrade: raw 101 handshake through proxy then bytes echo both ways`
  - `upgrade under /__maestro/ refused`
  - `wrong Host header → 403`
  - `upstream down → 502 HTML containing the overlay script tag`
  - `upstream resets mid-body → client response ends with error, proxy still serves next request`. This is Review Focus 1.
  - `client aborts streaming download → upstream request socket closed`. This is Review Focus 2.
- [ ] **Step 2:** Run `node --test test/serve/proxy.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Use `http.request` with `agent: false` or a keep-alive agent. Set `Accept-Encoding: identity`.
  - Non-injectable responses go through `res.writeHead` and `upstream.pipe(res)`. Injectable ones are buffered, decoded and injected.
  - Upgrades use `net.connect` and a raw request write, then piping both sockets into each other.
  - On `res` close or `req` aborted, destroy the upstream request.
- [ ] **Step 4:** Run the test file. Expected: PASS.
- [ ] **Step 5: Commit** with the message `serve: reverse proxy with injection and websocket pass-through`.

### Task 6: `/__maestro/` routes and SSE

**Files:**
- Create: `src/serve/proxy-routes.ts`
- Test: `test/serve/proxy-routes.test.ts`

**Interfaces:**
- Consumes: Task 2 (`enqueue`, `listAnnotations`, `changedSince`, `AnnotationInput`), Task 5 `LocalHandler`, Task 7 `liveOverlayScript()`.
- Produces: `function createLocalHandler(o: { store: Store; root: string; checkout: string; slug: string; target: URL; now: () => number; pollMs?: number; log: (line: string) => void }): LocalHandler & { close(): void };`

- [ ] **Step 1: Write the failing tests.** Drive the handler through `createProxyServer` with a dummy target.
  - `GET /__maestro/health → {root, target, slug}`
  - `GET /__maestro/overlay.js → text/javascript, cache-control no-store, body === liveOverlayScript()`
  - `POST annotations with matching Origin → 200 {id, seq, state:"queued"}; same client_id again → same id`
  - `POST wrong Origin → 403; invalid body → 400 with zod path; 70 KB body → 413`
  - `GET annotations?url=/a returns only /a rows for the slug`
  - `GET events receives {id,state:"addressed",reply} within one poll after address()` uses `pollMs: 20`
  - `close() stops the poll timer and ends SSE clients`
- [ ] **Step 2:** Run the test file. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Poll `changedSince(after = last seen updated_at)` every `pollMs` (default 500), only while at least one SSE client is connected.
  - The 64 KB limit is counted while the body streams in.
- [ ] **Step 4:** Run the test file. Expected: PASS.
- [ ] **Step 5: Commit** with the message `serve: proxy annotation routes and state events`.

### Task 7: Live overlay

**Files:**
- Create: `src/serve/live-overlay.ts`
- Modify: `src/serve/overlay.ts` (export only; `buildSelector` and `escapeCssIdent` stay unchanged)
- Test: `test/serve/live-overlay.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type Box = { x: number; y: number; w: number; h: number };
  function describeElement(el: SelectorElement & { textContent: string | null; getBoundingClientRect(): {left:number;top:number;width:number;height:number} }, scroll: { x: number; y: number }, isUniqueId: (id: string) => boolean): { selector: string; snippet: string; box: Box };
  function elementsInRegion(rect: Box, candidates: Array<{ el: unknown; box: Box; depth: number }>): unknown[];  // intersecting, shallowest first, outermost only (drop descendants of chosen), ≤10
  function annotationPayload(o: { clientId: string; slug: string; kind: "element"|"region"; location: { pathname: string; search: string; hash: string }; title: string; viewport: {...}; target: ...; text: string }): AnnotationInput;
  function liveOverlayScript(): string;   // self-contained IIFE; inlines the helpers above plus buildSelector/escapeCssIdent via fn.toString()
  ```

- [ ] **Step 1: Write the failing tests.**
  - `describeElement trims snippet to 200 chars and adds scroll to box`
  - `elementsInRegion returns intersecting outermost elements, max 10`
  - `annotationPayload url is pathname+search+hash and parses with AnnotationInput`
  - `liveOverlayScript parses as a script (new Function) and contains no import/export`
  - `liveOverlayScript references /__maestro/annotations and /__maestro/events and reads data-maestro-slug from document.currentScript`
- [ ] **Step 2:** Run the test file. Expected: FAIL.
- [ ] **Step 3: Implement the script body.** It follows spec §4:
  - A closed shadow root on `<maestro-annotate>`.
  - Pick, Region and Panel controls.
  - Click capture during a pick.
  - A retry queue keyed by `client_id` (`crypto.randomUUID()`).
  - `history.pushState` and `history.replaceState` are patched, plus a `popstate` listener.
  - An SSE `EventSource('/__maestro/events')` updates state badges.
  - Hovering a panel item outlines its element, or shows "element not found".
- [ ] **Step 4:** Run the test file. Expected: PASS.
- [ ] **Step 5: Commit** with the message `serve: live annotation overlay`.

### Task 8: Proxy lifecycle and CLI

**Files:**
- Modify: `src/serve/lifecycle.ts`, `src/cli/main.ts` (`serve --proxy [arg] [--slug S]` and an internal `_proxy root port target slug`), `src/cli/args.ts` (USAGE)
- Test: `test/serve/lifecycle.test.ts` (extend)

**Interfaces:**
- Consumes: Tasks 3, 5, 6. Also `assignPorts(ctx, {path, branch, services: ['maestro-proxy', ...configured]})` and `ctx.cfg.services`.
- Produces:
  ```ts
  function proxyRecordPath(main: string, branch: string): string;   // <branch>.proxy.json
  function serveProxy(ctx: Ctx, o: { cwd: string; target?: string; slug: string; waitMs?: number }): Promise<{ url: string; port: number; pid: number; started: boolean; target: string }>;
  function runProxy(root: string, port: number, o: { target: URL; slug: string; store: Store; checkout: string; now: () => number }): Promise<void>;
  ```
  `stopServe` also stops the proxy record for the same branch and returns `{ stopped, proxyStopped }`.

- [ ] **Step 1: Write the failing tests.** Use the existing stubbed-spawn and health patterns in `lifecycle.test.ts`.
  - `serveProxy spawns _proxy with resolved target and maestro-proxy port, writes proxy record`
  - `serveProxy reuses a healthy record with the same target`
  - `serveProxy restarts when the target differs`
  - `serveProxy refuses in the main checkout and on a non-localhost target before spawning`
  - `stopServe stops both docs server and proxy`
- [ ] **Step 2:** Run `node --test test/serve/lifecycle.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - Factor the lock, record and health loop out of `serve` so both kinds share it. Health for a proxy is `/__maestro/health`, matching `root` and `target`.
  - `--slug` is required with `--proxy`; it is validated with `validSlug`.
- [ ] **Step 4:** Run the lifecycle and server tests. Expected: PASS. Then run `npm run typecheck`.
- [ ] **Step 5: Commit** with the message `serve: --proxy lifecycle`.

### Task 9: Controller tools, `ux annotations|address|follow`

**Files:**
- Create: `src/ux/follow.ts`
- Modify: `src/mcp/ux-tools.ts`, `src/cli/ux.ts`, `src/cli/args.ts`
- Test: `test/ux/follow.test.ts`, `test/mcp/ux-annotations.test.ts`, `test/cli/ux.test.ts` (extend)

**Interfaces:**
- Consumes: Task 2. Also `frame` from `src/inbox/framing.ts`.
- Produces:
  ```ts
  function followLine(a: Annotation): string;  // exact: `ux annotation #${seq} queued on ${url}: "${text first line, ≤120 chars}" (call ux_annotations)`
  function follow(o: { store: Store; checkout: string; slug: string; write: (line: string) => void; pollMs: number; signal: AbortSignal; sleep: (ms: number) => Promise<void> }): Promise<void>;
  ```
  The MCP tools are `ux_annotations({slug?})` and `ux_address({id, reply})`. The CLI commands are `maestro ux annotations [<slug>] [--json]`, `maestro ux address <id> --reply T [--json]` and `maestro ux follow <slug>`.

- [ ] **Step 1: Write the failing tests.**
  - `follow prints backlog oldest first, then only new queued rows, never changes state`
  - `follow stops when signal aborts`
  - `followLine truncates and keeps only the first line of text`
  - `ux_annotations returns framed text/snippet and marks delivered; second call empty`
  - `ux_address returns the updated annotation; unknown id is a tool error`
  - `cli ux annotations --json and ux address round-trip; ux follow usage errors without slug`
- [ ] **Step 2:** Run the three test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Wrap each annotation's `text` and `snippet` with `frame({id, kind:"ux-annotation", from:"reviewer", body})`.
  - `checkout` is the realpath git toplevel of the cwd, the same key nudge uses.
- [ ] **Step 4:** Run the files. Expected: PASS.
- [ ] **Step 5: Commit** with the message `ux: annotations, address and follow`.

### Task 10: Skill, role briefs, spec pointer

**Files:**
- Modify:
  - `plugin/skills/ux-review/SKILL.md`: add a Live review section per spec §7, including the CSP note.
  - `agents/dev.md` and `agents/ux-designer.md`: one paragraph on live annotations (a real DOM element and route; if the selector fails, find the element by snippet and route).
  - `docs/superpowers/specs/2026-10-20-maestro-ux-live-review-design.md`: a one-line pointer.
- Test: `test/skills.test.ts` (extend)

- [ ] **Step 1: Write the failing tests.**
  - `ux-review skill documents --live, maestro serve --proxy, ux follow under Monitor, ux_annotations, ux_address and the CSP note`
  - `dev and ux-designer briefs mention live annotations`
- [ ] **Step 2:** Run `node --test test/skills.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write the prose.** Follow the existing skill's table and gate style. User questions go through AskUserQuestion.
- [ ] **Step 4:** Run the test file. Expected: PASS.
- [ ] **Step 5: Commit** with the message `docs: live ux review path`.

### Task 11: Nudge clause (after feat/inbox-nudge merges)

**Files:**
- Modify: `src/inbox/nudge.ts`
- Test: `test/inbox/nudge.test.ts` (extend)

**Interfaces:**
- Consumes: `pendingCount` from Task 2. The import chain must stay light: `src/ux/annotations.ts` must not import zod at module top level for this path. Put `pendingCount` in `src/ux/annotations-count.ts`, which imports only store types, and re-export it from `annotations.ts`.

- [ ] **Step 1: Write the failing tests.**
  - `controller reminder appends "N new UI annotations; call the maestro \`ux_annotations\` tool." when annotations are pending`
  - `annotations-only pending produces a reminder; second call silent`
  - `other checkout's annotations are not counted`
- [ ] **Step 2:** Run `node --test test/inbox/nudge.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** in `pendingReminder`'s controller branch.
- [ ] **Step 4:** Run the file. Expected: PASS. Then check the `_inbox-pending` timing test or budget, if inbox-nudge added one.
- [ ] **Step 5: Commit** with the message `inbox: nudge for pending ux annotations`.
