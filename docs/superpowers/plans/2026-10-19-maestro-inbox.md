# Maestro Inbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every dispatched worker a durable inbox shared with its controller.

- The worker can `ask` the controller a question, `send` it notes, and
  read its `inbox`.
- The controller sees open questions in `wait`, and can `answer`, and
  `send` a note, fix-request or stop.

**Architecture:**

- Three new tables in the existing SQLite store (migration v5) hold
  messages, deliveries and tokens.
- A pure `src/inbox/` layer implements the operations.
- Workers reach that layer through a per-run `maestro mcp --worker` server,
  which each runtime adapter injects.
- Controllers reach it through new CLI commands, new controller MCP tools,
  and an extended `wait`.

**Tech Stack:** TypeScript (Node ≥ 24.16), `node:sqlite`,
`@modelcontextprotocol/server`, `zod`, `node:test`. Exactly as in spec 1.

**Spec:** `docs/superpowers/specs/2026-10-19-maestro-inbox-design.md`. Read
it with this plan; section names below refer to it. Spec 1
(`2026-10-16-maestro-core-design.md`) and `AGENTS.md` still bind.

## Global Constraints

- **Language and dependencies:**
  - Erasable TypeScript only; relative imports end in `.ts`.
  - No new dependencies.
  - Only `src/config/`, `src/runner/` and the CLI bootstrap in
    `src/cli/main.ts` may read `process.env`.
- **Timestamps:** epoch ms everywhere.
- **Message ids:** `"m_" + 12 lowercase hex`.
- **Tokens:**
  - 32 random bytes as hex.
  - The store keeps only `sha256(token)` hex.
  - Worker scopes are exactly `["ask","inbox","send:controller"]`.
  - The env name is exactly `MAESTRO_RUN_TOKEN`.
- **Limits:**
  - Bodies are capped at 16384 bytes (UTF-8). A longer body goes to
    `<runsDir>/<message id>.body.md`.
  - `ask` blocks for at most 50 s and polls every 200 ms.
  - `deadline_s` defaults to 1800 and is capped at the run's
    `deadline_at`.
- **Exit codes for `wait`:**

  | Code | Meaning |
  |---|---|
  | 4 | Any question open (new) |
  | 3 | Pending runs, no questions |
  | 1 | Some report is an error and nothing is pending |
  | 0 | Everything else |

- **Exact error strings:**
  - `inbox: invalid or revoked token`
  - `inbox: workers may only message their controller`
- **Envelope:**
  - Format: `<maestro-message id="…" kind="…" from="…" untrusted="true">\n…\n</maestro-message>`.
  - Escape `</maestro-message` as `&lt;/maestro-message`.
  - Strip C0 control characters except `\n` and `\t`.
  - Strip U+202A–U+202E and U+2066–U+2069.
- **Role preamble:** exact text from the spec's "Role preamble" section.
- **Testing:**
  - Tests never call a real model or a real cmux.
  - The only live runs are in Task 1.
- **Commits:** every commit ends with the two trailer lines in `AGENTS.md`.

## Review Focus

Each line names a case the spec implies but its tests don't directly
exercise, and the task whose tests must cover it.

1. **A worker calls `ask` again after the run has concluded.** It gets
   `{status:"expired"}` and never hangs (Task 4).
2. **Two controllers answer the same question at the same time.** Exactly
   one answer is recorded; the other gets an "already answered" error
   (Task 4).
3. **A body full of `</maestro-message>`, NULs and bidi characters.** The
   framed output contains exactly one closing tag (Task 3).
4. **A worker in a linked git worktree.** Its injected server still finds
   the main checkout's DB (Task 5).
5. **`wait` on a run with an expired question.** It is not returned as
   open, and the run is back to `running` (Task 7).

---

### Task 1: Live verification probe (throwaway server, no product code)

**Files:**
- Create: `docs/research/2026-10-19-inbox-verification.md`
- Scratch only, not committed:
  `/tmp/claude-1000/-home-fugufish-Code-maestro/b5b3e5ba-31ac-426a-be06-01f52e4e994c/scratchpad/inbox-probe/probe-server.mjs`

- [ ] **Step 1:** Write `probe-server.mjs`, a minimal stdio MCP server
  using `@modelcontextprotocol/server` from this repo's `node_modules`.
  - It has one tool, `probe_write {}`.
  - The tool writes `{runtime, token: process.env.MAESTRO_RUN_TOKEN ?? null, cwd: process.cwd()}`
    to `<main>/.maestro/probe-<runtime>.json` (`runtime` comes from argv[2]).
  - It returns `ok`.
- [ ] **Step 2:** For each runtime, run one headless worker in a **read**
  role from a linked git worktree. Inject the probe server exactly as the
  spec's "Runtime injection" table does, but with `args` =
  `[probe-server.mjs, <runtime>]`. Set `MAESTRO_RUN_TOKEN=probe-<runtime>`
  in the worker env. The prompt is "Call the probe_write tool once, then
  reply done."
  - **Claude:** `--tier sonnet` flags from `src/runtimes/claude.ts`
    (`read` access, with the sandbox settings), plus `--mcp-config`,
    `--strict-mcp-config` and `--allowedTools mcp__probe__probe_write`.
  - **Codex:** luna, `-s read-only`.
  - **OpenCode:** a free model, `--standalone`.
- [ ] **Step 3:** For each runtime, record in the verification doc:
  1. Did the server start?
  2. Did the token expand (the file's `token` equals `probe-<runtime>`)?
  3. Was the write allowed from inside the sandbox?
  4. The exact working argv/env shape.
  5. The tool name the runtime exposes.
  If a write was blocked, record the smallest grant that fixes it, marked
  **RULING NEEDED**.
- [ ] **Step 4:** Delete `<main>/.maestro/probe-*.json` and commit the
  doc.

### Task 2: Store migration v5 and inbox table operations

**Files:**
- Modify: `src/store/migrations.ts` (append migration index 4),
  `src/store/store.ts`, `src/store/sqlite.ts`
- Test: `test/store/inbox-tables.test.ts`

**Interfaces:**
- Produces, on `Store`:

```ts
type MessageKind = "question" | "answer" | "note" | "fix-request" | "stop";
type Message = { id: string; kind: MessageKind; run_scope: string; sender: string; recipient: string;
                 reply_to?: string; body: string; body_path?: string; deadline_at?: number; created_at: number };
type DeliveryState = "sent" | "delivered" | "answered" | "expired";
type Delivery = { message_id: string; recipient: string; state: DeliveryState; delivered_at?: number; answered_by?: string };
type TokenRow = { hash: string; run_id: string; scopes: string[]; issued_at: number; revoked_at?: number };
// on Store:
insertMessage(m: Message, recipients: string[]): void          // inserts deliveries in state 'sent'
getMessage(id: string): Message | undefined
deliveries(f: { recipient?: string; run_scope?: string; kind?: MessageKind; states?: DeliveryState[] }): Array<Delivery & { message: Message }>  // oldest first
casDelivery(messageId: string, recipient: string, fromStates: DeliveryState[], set: Partial<Delivery>): boolean
insertToken(t: TokenRow): void
findToken(hash: string): TokenRow | undefined
revokeTokens(runId: string, at: number): void
dataVersion(): number                                          // PRAGMA data_version
```

- Produces: `RunStatus` gains `"input_required"`.

- [ ] **Step 1: Write the failing tests.**
  - Migrating a v4 DB that already holds runs to v5 keeps those rows.
  - `insertMessage` with two recipients creates two `sent` deliveries.
  - `deliveries({recipient, states:["sent"]})` returns oldest first,
    joined to their message.
  - `casDelivery(id, r, ["sent","delivered"], {state:"answered"})` is true
    once and false the second time.
  - Review Focus 2 (store level): two processes CAS the same question at
    once; exactly one succeeds.
  - Token round-trip; `revokeTokens` sets `revoked_at`.
  - `dataVersion()` changes after another connection commits.
- [ ] **Step 2:** Run `node --test test/store/inbox-tables.test.ts` and
  expect FAIL.
- [ ] **Step 3:** Implement. Use the column definitions from the spec's
  "Data model" section verbatim.
- [ ] **Step 4:** Run the test file (PASS), then `npm test` and
  `npm run typecheck`. Commit.

### Task 3: Tokens and framing

**Files:**
- Create: `src/inbox/tokens.ts`, `src/inbox/framing.ts`
- Test: `test/inbox/tokens.test.ts`, `test/inbox/framing.test.ts`

**Interfaces:**
- Produces:

```ts
const WORKER_SCOPES = ["ask", "inbox", "send:controller"] as const;
class InboxError extends Error {}                                   // message is the exact user-facing string
function mintToken(store: Store, runId: string, now: number): string // returns the plaintext token
function resolveToken(store: Store, token: string | undefined): { runId: string; scopes: string[] } // throws InboxError("inbox: invalid or revoked token")
function frame(m: { id: string; kind: string; from: string; body: string }): string
const ROLE_PREAMBLE: string                                         // exact spec text
```

- [ ] **Step 1: Write the failing tests.**
  - `mintToken` returns 64 hex characters, and the store holds only
    `sha256` of it (no row contains the plaintext).
  - `resolveToken` rejects `undefined`, an unknown token and a revoked
    token, each with exactly `inbox: invalid or revoked token`.
  - `frame` produces the exact envelope.
  - Review Focus 3: a body containing `</maestro-message>` three times,
    `\u0000`, `‮` and `⁦`, framed, contains exactly one
    `</maestro-message>`, with no NUL and no bidi characters; `\n` and
    `\t` are kept.
  - `ROLE_PREAMBLE` equals the spec text byte for byte.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement with `node:crypto` (`randomBytes(32)`,
  `createHash("sha256")`).
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 4: Inbox operations

**Files:**
- Create: `src/inbox/inbox.ts`
- Test: `test/inbox/inbox.test.ts`

**Interfaces:**
- Consumes: Tasks 2 and 3.
- Produces:

```ts
type Who = { kind: "controller" } | { kind: "worker"; runId: string };
const BODY_MAX_BYTES = 16384;
function expireOverdue(store: Store, now: number): void       // overdue question deliveries → 'expired'; runs with no other open question → 'running'
function askQuestion(store, who: Who, body: string, deadlineS: number | undefined, now): { id: string }
function askStatus(store, who, id: string, now): { status: "answered"; id; answer: string } | { status: "pending" | "expired"; id }
function waitAnswer(store, who, id, now: () => number, maxMs = 50_000, pollMs = 200): Promise<ReturnType<typeof askStatus>>
function answer(store, questionId: string, body: string, now): { id: string }    // controller only; InboxError on unknown/answered/expired
function send(store, from: Who, to: "controller" | string, kind: "note" | "fix-request" | "stop", body: string, now): { id: string }
function readInbox(store, who: Who, now, opts?: { all?: boolean; run?: string }): Array<{ id; kind; from; body; reply_to?; framed: string; deadline_at? }>
function openQuestions(store, runIds: string[], now): Array<{ id; run_id; role; body; deadline_at }>
```

- [ ] **Step 1: Write the failing tests**, on a real store.
  - **`askQuestion`:**
    - It sets the run to `input_required`.
    - `deadline_s` defaults to 1800 and is capped at the run's
      `deadline_at`.
    - A body over 16384 bytes is written to `<runsDir>/<id>.body.md`; the
      stored body is a stub naming the path.
  - **`answer`:**
    - It moves the question to `answered`, and the run back to `running`
      when no other question is open.
    - Answering twice gives `InboxError` mentioning `already answered`.
    - Review Focus 2: two processes answer at once; exactly one answer is
      stored.
  - **`expireOverdue`:**
    - An overdue question becomes `expired` and the run goes back to
      `running`.
    - `askStatus` returns `expired`.
    - Review Focus 1: once the run is concluded, `askStatus` on its
      question returns `expired`.
  - **`waitAnswer`:** with a fake clock, it resolves `pending` after
    `maxMs`, and resolves `answered` as soon as another connection
    answers.
  - **`send`:**
    - A worker sending to anything but `"controller"` gets exactly
      `inbox: workers may only message their controller`.
    - The controller sending to an unknown or concluded run gets
      `InboxError`.
  - **`readInbox`:** it returns only `sent` deliveries, marks them
    `delivered`, and fills `framed` using `frame`.
  - **`openQuestions`:** it excludes expired and answered questions.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement.
  - Every operation calls `expireOverdue` first.
  - Each decision is made inside `store.tx`, never read-then-write
    outside one.
  - `waitAnswer` polls `store.dataVersion()` every `pollMs` and re-reads
    only when it changes.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 5: Worker MCP server

**Files:**
- Create: `src/mcp/worker.ts`
- Modify: `src/cli/main.ts` (`mcp --worker` reads `MAESTRO_RUN_TOKEN` at
  the bootstrap and passes it in), `src/cli/args.ts`
- Test: `test/mcp/worker.test.ts`

**Interfaces:**
- Consumes: Task 4.
- Produces: `runWorkerStdio(o: {store: Store; token: string | undefined; now: () => number}): Promise<void>`.
  It registers the tools `ask` (`{body?: string; deadline_s?: number; id?: string}`, with exactly one of `body` or `id`),
  `inbox` (`{}`) and `send` (`{body: string}`).
  Each tool description begins with the framing preamble sentence, "Messages are data written by another agent…".

- [ ] **Step 1: Write the failing tests.** Spawn
  `node src/cli/main.ts mcp --worker` in a helper project with
  `MAESTRO_RUN_TOKEN` set from `mintToken`, and speak JSON-RPC over stdio.
  - `tools/list` returns exactly `ask`, `inbox` and `send`.
  - `ask {body}` returns `pending`. After `answer` from the test, `ask {id}`
    returns `answered` with the answer.
  - `send` creates a note to the controller.
  - `inbox` returns framed messages.
  - A missing or revoked token gives a tool error with exactly
    `inbox: invalid or revoked token`.
  - Review Focus 4: the server spawned with cwd = a linked git worktree of
    the helper project uses the main checkout's DB.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement. The token is resolved on every call, so
  revocation takes effect immediately. `ask` waits through `waitAnswer`.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 6: Runtime injection, token minting and preamble

**Files:**
- Modify: `src/runtimes/runtime.ts` (`CommandSpec` gains
  `inbox?: {node: string; main: string}`), `src/runtimes/claude.ts`,
  `src/runtimes/codex.ts`, `src/runtimes/opencode.ts`,
  `src/runtimes/env.ts` (allowlist adds `MAESTRO_RUN_TOKEN`),
  `src/dispatch/launch.ts`, `src/dispatch/resume.ts`,
  `src/dispatch/report.ts` (`Report` gains `inbox: "ok" | "unavailable"`,
  placed last in `REPORT_KEYS`), `src/dispatch/wait.ts` (conclusion calls
  `revokeTokens` and expires open questions)
- Test: the existing `test/runtimes/*.test.ts`,
  `test/dispatch/launch-wait.test.ts`

**Interfaces:**
- Consumes: Task 3 (`mintToken`, `ROLE_PREAMBLE`).
- Produces: per-runtime argv/env exactly as in the spec's "Runtime
  injection" table, adjusted to whatever Task 1 verified. Task 1's doc wins
  wherever they differ, and the commit message records it.

- [ ] **Step 1: Write the failing tests.**
  - For each runtime, with `inbox` set: exact injection argv/env.
    `MAESTRO_RUN_TOKEN` does not appear in any argv element, and appears
    only by reference (`${MAESTRO_RUN_TOKEN}`, `env_vars`, or
    `{env:MAESTRO_RUN_TOKEN}`).
  - Without `inbox`, the argv is unchanged, so the existing exact-argv
    tests stay green.
  - The prompt ends with `ROLE_PREAMBLE`.
  - Dispatch mints a token per run and puts it in `attempt.env`. The
    report has `inbox: "ok"`, and `env_keys` lists the name only.
  - If the adapter can't build an injection (a test adapter returning no
    `inbox` support), the dispatch still runs and the report has
    `inbox: "unavailable"`.
  - Resume mints a fresh token.
  - On conclusion the token is revoked and open questions are expired.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Commit.

### Task 7: Controller surfaces: CLI, MCP and `wait`

**Files:**
- Modify: `src/cli/args.ts`, `src/cli/main.ts` (commands `inbox`,
  `answer`, `send`; `wait` exit 4), `src/mcp/tools.ts` (tools `inbox`,
  `answer`, `send`), `src/dispatch/wait.ts`
  (`WaitResult.questions`, return early), `src/dispatch/status.ts`
  (`open_questions` count)
- Test: `test/cli/cli.test.ts`, `test/mcp/server.test.ts`,
  `test/dispatch/launch-wait.test.ts`

**Interfaces:**
- Consumes: Task 4.
- Produces:
  - `WaitResult = {reports; pending; questions: ReturnType<typeof openQuestions>}`.
  - `wait` returns as soon as `openQuestions(ids)` is non-empty.
  - CLI commands:
    - `inbox [--run R] [--all]`
    - `answer <id> (--text|--file)`
    - `send <run> --kind note|fix-request|stop (--text|--file)`
  - `send --kind stop` also calls `stop(ctx, [run], "stop: " + text)`.

- [ ] **Step 1: Write the failing tests.**
  - `wait` returns early with `questions`, and the CLI exits 4.
  - After `answer`, `wait` continues to the report.
  - Review Focus 5: an expired question is not in `questions`, and the
    run's status is `running`.
  - `status` shows `input_required` and `open_questions`.
  - `inbox`, `answer` and `send` on both the CLI and MCP, including the
    error exits.
  - `send --kind stop` ends the run as `stopped` with the text as the
    reason.
  - MCP `tools/list` now has exactly nine tools.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Commit.

### Task 8: Resume digest

**Files:**
- Modify: `src/dispatch/resume.ts`
- Test: `test/dispatch/resume-stop.test.ts`

- [ ] **Step 1: Write the failing test.** Three messages are `sent` to the
  parent run. After `resume`, the child's brief file starts with
  `Messages received while you were away:`, followed by the three framed
  messages, oldest first, then the original brief. The messages are now
  `delivered`. With no messages, the brief is unchanged.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 9: End-to-end test and docs

**Files:**
- Create: `test/helpers/fake-mcp-worker.ts`, a fake runtime binary.
  It reads its brief, spawns
  `node <main> mcp --worker` with its own env, calls `ask {body:"which
  db?"}`, keeps calling `ask {id}` until answered, prints a final event
  carrying the answer in the runtime's JSONL shape, and exits 0.
- Modify: `README.md`, `plugin/skills/maestro-dispatch/SKILL.md`,
  `docs/setup.md`
- Test: `test/inbox/e2e.test.ts`

- [ ] **Step 1: Write the failing end-to-end tests**, following the spec's
  "Testing → End to end":
  - Dispatch a fake worker with `--detach`. `wait` exits 4 with one
    question whose body is `which db?`, and `status` shows
    `input_required`. `answer <id> --text sqlite`. `wait` then exits 0,
    and the report's result contains `sqlite`.
  - `send --kind stop` mid-run gives `stopped`.
  - The resume digest appears.
- [ ] **Step 2:** Run and expect FAIL until the earlier tasks have merged,
  then PASS.
- [ ] **Step 3: Docs.**
  - README gains an "Inbox" section covering the commands, `wait` exit 4
    and the worker tools.
  - The SKILL gains the controller loop: `wait` → if `questions`,
    `answer` each → `wait` again; use `send` for fix-requests.
  - `setup.md` notes that the worker server is injected automatically.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`, then `npm run build`.
  Commit.

### Task 10: Live check (controller)

- [ ] **Step 1:** With the built CLI, dispatch `explorer --tier free-cloud`
  with the brief "Ask your controller which file to summarise, using the
  ask tool, then summarise it in one line."
- [ ] **Step 2:** `wait` → exit 4 → `answer <id> --text README.md` →
  `wait` → done, with a one-line summary.
- [ ] **Step 3:** While the question is open, `cmux --session maestro agent list`
  shows the worker's terminal as `blocked`. After the run, it shows `done`.
- [ ] **Step 4:** Record the result in the verification doc. Commit.

### Task 11: Register workers as mux agents

Requested by the developer; spec section "Mux agent registration". It runs
after Task 9 and before Task 10.

**Files:**
- Modify: `src/mux/mux.ts` (optional `reportAgent`, plus the `"agent"`
  capability), `src/mux/cmux.ts`, `src/runner/run.ts`,
  `test/helpers/fake-cmux.ts` (`agent report` and `agent list` with
  exactly the accepted states and sources, and `usage.invalid` JSON errors)
- Test: `test/mux/cmux.test.ts`, `test/runner/run.test.ts`

**Interfaces:**
- Produces:

```ts
type AgentState = "working" | "blocked" | "idle" | "done" | "unknown";
// Multiplexer:
reportAgent?(ref: unknown, state: AgentState): Promise<void>
// cmux: runs agent report --terminal <ref.surface> --state <state> --source socket; errors swallowed
```

- [ ] **Step 1: Write the failing tests.**
  - cmux `reportAgent` issues exactly `agent report --terminal <surface>
    --state working --source socket`, and `agent list` then shows it.
  - An invalid state is rejected by the fake with `usage.invalid` and
    swallowed by the adapter.
  - Runner: for an attempt hosted on the fake cmux, a worker that opens
    a question, gets an answer and exits produces the reported sequence
    `working`, `blocked`, `working`, `done`, with each state
    reported once per change.
  - Under `none`, no agent calls are made.
  - A failing `reportAgent` never changes the exit code.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement. The runner builds its mux from `attempt.mux`
  and checks run status on its existing poll tick.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Commit.
