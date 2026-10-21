# Maestro Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build Maestro's core:

- config and routing;
- a SQLite run store;
- the runner;
- adapters for Claude Code, Codex and OpenCode;
- the CLI and the stdio MCP server;
- the `none` and `cmux` multiplexers;
- a Claude Code plugin.

After milestone A, this repo builds itself through Maestro.

**Architecture:**

- There is no daemon. CLI and MCP calls are stateless and share
  `<main checkout>/.maestro/maestro.db`.
- A hidden `maestro _run <run>/<n>` runner supervises each worker in its
  own process group.
- Runtimes and multiplexers sit behind small interfaces.
- Run state lives only in the store, never in the multiplexer.

**Tech Stack:**

- TypeScript (ESM). Node's built-in type stripping runs tests; `tsc` builds
  `dist/`.
- Node ≥ 24.16, using `node:sqlite` and `node:test`.
- `yaml`, `zod` (v4), `@modelcontextprotocol/server` (SDK v2).

**Spec:** `docs/superpowers/specs/2026-10-16-maestro-core-design.md`. Read
it with this plan; section names below refer to it.

**Test checklist:** `docs/research/2026-10-16-shin-test-scenarios.md`.
Scenario numbers like "S17" refer to it.

## Global Constraints

- **Runtime:**
  - `"engines": {"node": ">=24.16"}`.
  - `"type": "module"`.
  - Source is erasable TypeScript only: no `enum`, `namespace` or
    parameter properties, so Node can strip the types.
  - Relative imports end in `.ts` (`rewriteRelativeImportExtensions` in
    tsconfig).
- **Dependencies:** runtime dependencies are only `yaml`, `zod`,
  `@modelcontextprotocol/server`. Dev dependencies are only `typescript`,
  `@types/node`. No native modules.
- **Environment access:** only `src/config/` and `src/runner/` read
  `process.env`. Everything else receives `env`, a `Clock` and a `Probe`
  as arguments.
- **Paths:**
  - the DB is `<main>/.maestro/maestro.db`;
  - the config is `<main>/.maestro/config.yml` and
    `<main>/.maestro/config.local.yml`;
  - run files are `<main>/.maestro/runs/<run>.brief.md`,
    `<run>.<n>.jsonl` and `<run>.<n>.view.log`.
- **Run id:** `YYYYMMDDTHHMMSS-<role>-<hex6>`, in UTC.
- **Exit codes:**

  | Code | Meaning |
  |---|---|
  | 0 | ok |
  | 1 | run ended in error |
  | 2 | usage, config, routing or mux-required error |
  | 3 | `wait --for` elapsed with runs pending |

- **Deadlines:**

  | Deadline | Value |
  |---|---|
  | Startup | No pid by min(launch + 60 s, deadline + 10 s) |
  | Mux call | 12 s |
  | Health probe | 2 s total |
  | Stop grace | TERM, then KILL after 1 s; the stopper writes the exit itself after 2 s |
  | Polling | `wait` polls at 100 ms; mux liveness at most every 2 s; the runner polls at 250 ms |
  | MCP `wait` | default 50 s, max 110 s, progress every 10 s |
  | Default run timeout | `default_timeout_min` |

- **Sandboxing:** never pass `--dangerously-bypass-approvals-and-sandbox`,
  `bypassPermissions` or `danger-full-access`. Codex hook-trust bypass only
  with the `hooks` grant.
- **Worker env:** an allowlist, exactly:
  - `HOME`, `PATH`, `TERM`, `LANG`, `LC_*`, `USER`, `SHELL`,
    `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`;
  - the config's `env_passthrough`;
  - `MAESTRO_RUN_ID`.
- **Testing:** tests never call a real model CLI or a real cmux session.
  Run them with `npm test` (`node --test --test-concurrency=4
  "test/**/*.test.ts"`).
- **Commits:** every commit message ends with:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01AGSeFDjrSCgyhqAU2bpL7d
  ```

## Review Focus

Each line names a case the spec implies but the checklist doesn't
directly exercise. Its test is added to the task named at the end.

1. **Controller launched from inside an agent session.** `CLAUDE_CODE_*`,
   `CMUX_TUI_SOCKET` and `HERDR_*` are set; the worker env and the cmux
   call env contain none of them (Task 7, Task 17).
2. **Dispatch from a linked git worktree.** It uses the main checkout's DB
   and config, while the run's cwd is the worktree (Task 2).
3. **Concurrent dispatches.** Five `dispatch --detach` processes at once:
   five distinct runs, no `SQLITE_BUSY` surfaced, distinct pane claims
   (Task 3, Task 16).
4. **Brief with NUL bytes, non-UTF-8 bytes or a leading `-`.** It is passed
   by stdin or file, never as an argv flag; NUL is rejected with exit 2
   (Task 9).
5. **Stale pid after a reboot.** `pid` is recorded but `/proc/<pid>` has a
   different start time; it is never signalled, and the attempt is treated
   as dead (Task 8).

---

## Milestone A: built with native subagents

### Task 1: Scaffold and runtime verification

Verify the CLI behaviour that later adapters depend on, record fixtures,
and create the package skeleton.

**Files:**
- Create: `package.json`, `tsconfig.json`, `src/version.ts`,
  `test/smoke.test.ts`, `docs/research/2026-10-16-runtime-verification.md`
- Create: `test/fixtures/runtimes/{claude,codex,opencode}/*.jsonl`, copied
  unchanged from `~/Code/shin/lib/shin/dev/test/fixtures/runtimes/`
- Create: `test/fixtures/runtimes/opencode-v2/{success,tool_calls}.jsonl`
  plus `session-export.json` (recorded)

**Interfaces:**
- Produces: `npm test`, `npm run typecheck` (`tsc --noEmit`) and
  `npm run build` (`tsc -p .` → `dist/`).
- Produces: `bin` `maestro` → `dist/cli/main.js`.
- Produces: `export const VERSION: string`.

- [ ] **Step 1:** Write `test/smoke.test.ts` asserting
  `VERSION === pkg.version`. Run `npm test` and expect a failure (no
  module).
- [ ] **Step 2:** Create `package.json`, `tsconfig.json` (`strict`,
  `module: nodenext`, `erasableSyntaxOnly`, `rewriteRelativeImportExtensions`,
  `outDir: dist`) and `src/version.ts`. Run `npm install`, then `npm test`:
  PASS. Run `npm run typecheck`: no errors.
- [ ] **Step 3: Verify OpenCode v2.** Run one free-model call:
  `opencode run --standalone --format json -m opencode/<a free model> "say ok"`
  with `OPENCODE_CONFIG_CONTENT='{"permission":{"edit":"deny"}}'`.
  - Record stdout as `opencode-v2/success.jsonl`.
  - Find the command that returns tokens for that session (try `opencode
    session export <sid> --format json`, then `opencode export <sid>`).
    Save its output as `session-export.json`.
  - Record whether `step_finish` events carry tokens.
  - Record whether the config env var took effect: an edit is refused.
  - Record a second run, which reads a file and runs `ls`, as
    `opencode-v2/tool_calls.jsonl`.
- [ ] **Step 4: Verify Claude's flags without a model call.** Check that
  `claude --help` lists `--permission-prompts`, `--tools`,
  `--append-system-prompt`, `--settings` and `--allowedTools`. Write down
  the exact `--settings` sandbox JSON keys from the docs.
- [ ] **Step 5: Verify Codex sandboxes without a model call.** Use `codex
  sandbox` to check that a `[permissions.<name>]` profile can allow writes
  to `docs/**` only. Write the working `-c` overrides, or "not possible",
  to the notes.
- [ ] **Step 6:** Write `docs/research/2026-10-16-runtime-verification.md`
  with the findings and exact commands. These notes are what later tasks
  build on. Commit everything.

### Task 2: Config loading, merge and validation

**Files:**
- Create: `src/config/schema.ts`, `src/config/load.ts`,
  `src/config/merge.ts`, `src/config/checkout.ts`
- Test: `test/config/load.test.ts`, `test/config/merge.test.ts`,
  `test/config/checkout.test.ts`

**Interfaces:**
- Produces: types `Tier`, `Role`, `Grants` and `Config`:

```ts
type Runtime = "claude" | "codex" | "opencode"
type Price = {input:number; output:number; cache_read:number; cache_write:number; cache_write_1h?:number}
type Tier = {name:string; runtime:Runtime; models:string[]; context:number; health?:string; price?:Price}
type Grants = {network:boolean; writable:string[]; hooks:boolean}
type Role = {name:string; description:string; access:"read"|"docs"|"write"; grants:Grants;
             floor?:string; default_tier?:string; prompt:string /* resolved from prompt_file */}
type Config = {version:1; reference_tier?:string; multiplexer:"cmux"|"none"; docs_paths:string[];
               env_passthrough:string[]; default_timeout_min:number; tiers:Tier[];
               roles:Record<string,Role>; billing?:unknown; mainCheckout:string; dir:string}
```

- Produces:
  - `loadConfig(cwd: string): Config`, which throws
    `ConfigError {messages: string[]}`;
  - `findMainCheckout(cwd: string): string`, using `git rev-parse
    --path-format=absolute --git-common-dir`, then its parent;
  - `tierIndex(cfg, name): number`.
- Defaults: `multiplexer: "none"`, `docs_paths: ["docs/**","**/*.md"]`,
  `env_passthrough: []`, `default_timeout_min: 60`, grants all off.

- [ ] **Step 1: Write the failing tests.**
  - S5: tier order is preserved.
  - S6: a local file overrides one field of a tier.
  - S7: `after:` and `before:` insertion; with neither, the tier goes on
    top; unknown anchor; anchor on an existing tier; same-name replace.
  - S8: each validation message appears exactly as listed in
    `docs/research/2026-10-16-config-schema-draft.md` §3 for: unknown
    floor/default tier, default below floor, prompt and prompt_file
    together or neither, bad access, an unknown key at the root and inside
    a tier, `controller` as a tier name, `..` in `writable`.
  - All errors are collected and returned together.
  - `prompt_file` is resolved relative to `.maestro/`.
  - Review Focus 2: in a `git worktree add` checkout,
    `findMainCheckout(worktree)` returns the main checkout path.
- [ ] **Step 2:** Run `npm test` and expect FAIL.
- [ ] **Step 3:** Implement with strict zod objects. Merge follows the
  spec's "Local merge" rules. Validate the committed file first, then the
  merged result. Format messages `<file>: <path>: <message>`.
- [ ] **Step 4:** Run `npm test` and expect PASS. Commit.

### Task 3: SQLite store

**Files:**
- Create: `src/store/store.ts` (interface and types),
  `src/store/sqlite.ts`, `src/store/migrations.ts`
- Test: `test/store/sqlite.test.ts`

**Interfaces:**
- Produces: `openStore(dbPath: string): Store`, which applies WAL,
  `busy_timeout=5000`, `synchronous=NORMAL`, and migrations via
  `user_version`.
- Produces the `Store` interface:

```ts
type RunStatus = "pending"|"running"|"done"|"error"|"stopped"|"timeout"|"never_started"
type Run = {id; role; requested_tier; label; tags:Record<string,string>; brief_path; checkout; cwd;
            timeout_s; deadline_at; created_at; status:RunStatus; parent_run_id?; concluded_at?; report?:Report}
type Attempt = {run_id; n; tier; runtime; model; argv:string[]; env:Record<string,string>; mux; pane_ref?:unknown;
                launched_at; pid?; pgid?; pid_start?; started_at?; ended_at?; exit_code?; stop_requested_at?;
                stop_reason?; session_id?; error_kind?; fallback_reason?; tokens?:Tokens; cost_usd?; log_path}
interface Store {
  tx<T>(fn: () => T): T                    // BEGIN IMMEDIATE
  insertRun(r: Run): void; getRun(id): Run|undefined; listRuns(f:{active?, since?, tags?}): Run[]
  insertAttempt(a: Attempt): void; getAttempt(run, n): Attempt|undefined; attempts(run): Attempt[]
  casAttempt(run, n, where: Partial<Attempt>, set: Partial<Attempt>): boolean   // compare-and-set
  casRun(id, where: Partial<Run>, set: Partial<Run>): boolean
  panes: PaneRegistry   // added in Task 16
  muxState: {get(mux,key): string|undefined; set(mux,key,value): void}
}
```

- The attempt stores its full env; `env_keys` is derived from it for
  reports. `undefined` in a `where` field means `IS NULL`.

- [ ] **Step 1: Write the failing tests.**
  - Insert and get round-trip JSON columns.
  - `casAttempt(..., {exit_code: undefined}, {exit_code: 0})` is true the
    first time and false the second (first exit wins).
  - `casRun(... {concluded_at: undefined} ...)` concludes exactly once.
  - `listRuns({active:true})` returns only unconcluded runs.
  - Review Focus 3: 5 child processes each insert 50 runs at the same
    time; all 250 exist and none throws `SQLITE_BUSY`.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement on `DatabaseSync`. Columns follow the spec's
  Store section, with tokens as four `tok_*` columns.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 4: Prices and cost math

**Files:**
- Create: `src/costs/price.ts`
- Test: `test/costs/price.test.ts`

**Interfaces:**
- Produces: `type Tokens = {input:number; output:number; cache_read:number; cache_write:number}`.
- Produces: `cost(tokens: Partial<Tokens>, price: Price|undefined): number | null`.

- [ ] **Step 1: Write the failing tests** (S29).
  - `cost({input:1e6, output:1e6}, {input:2, output:10, cache_read:.2, cache_write:2.5}) === 12`.
  - Missing kinds count as 0.
  - Extra keys are ignored.
  - With `price` undefined, the result is `null`.
  - A negative or NaN price gives `null`.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement it.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 5: Routing

**Files:**
- Create: `src/routing/probe.ts`, `src/routing/resolve.ts`,
  `src/routing/settle.ts`, `src/routing/after.ts`
- Test: `test/routing/*.test.ts`

**Interfaces:**
- Consumes: `Config`, `Tier`, `Role` (Task 2).
- Consumes from Task 6, which can land first or in parallel with a stub:
  - `canProvide(runtime, access, grants): boolean`;
  - `promptCountsTowardContext(runtime): boolean`.
- Produces:

```ts
interface Probe { onPath(bin: string): boolean; healthy(url: string, timeoutMs: number): Promise<boolean> }
function realProbe(env: Record<string,string>): Probe     // 2 s total deadline incl. slow-trickle bodies
type Placement = {tier: Tier; model: string; fellBack: boolean; reason: null|"unreachable"|"grants"|"context"|"model_unavailable"|"rate_limited"}
function resolve(cfg: Config, role: Role, requested?: string): Tier          // throws RoutingError
function settle(cfg, role, tier: Tier, briefChars: number, probe: Probe): Promise<Placement>
function after(cfg, role, prev: {tier: Tier; model: string; errorKind: ErrorKind}, briefChars, probe): Promise<Placement | null>
type ErrorKind = "model_unavailable" | "context_exceeded" | "rate_limited" | "other"
```

- [ ] **Step 1: Write the failing tests** for S1–S4, S10–S16 and S17–S21,
  using a fake `Probe`.
  - The fit check: `fits(briefChars, tier)` is `briefChars/4 <=
    0.75 * tier.context`. Exactly 75% fits.
  - S13: the role prompt is added to `briefChars` when
    `promptCountsTowardContext(runtime)` is true (Codex and OpenCode,
    whose prompt is sent inline).
  - S14: `realProbe` against a local `http.createServer` that trickles one
    byte every 500 ms resolves to `false` within 2.2 s.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement following the spec's "Routing and fallback"
  section. `after` returns `null` for `other` errors and at the top of the
  ladder.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 6: Runtime adapter interface and Claude adapter

**Files:**
- Create: `src/runtimes/runtime.ts`, `src/runtimes/claude.ts`,
  `src/runtimes/view.ts`, `src/runtimes/index.ts`
- Test: `test/runtimes/claude.test.ts`, `test/runtimes/view.test.ts`

**Interfaces:**
- Produces:

```ts
type CommandSpec = {prompt: string; brief: string; briefFile?: string; model: string; access: Role["access"];
                    grants: Grants; resumeSession?: string; docsPaths: string[]; checkout: string}
type Command = {argv: string[]; env: Record<string,string>; stdin?: string}
type Parsed = {model?: string; sessionId?: string; isError: boolean; result: string; tokens: Tokens; errorKind?: ErrorKind}
interface RuntimeAdapter {
  name: Runtime
  command(spec: CommandSpec): Command        // env = runtime-specific additions only
  parse(jsonl: string): Parsed               // tolerant of a truncated last line
  view(event: unknown): string[]
  canProvide(access, grants): boolean
  promptCountsTowardContext: boolean
  weakerConfinement(access): string | null   // warning text for config check / report
}
function runtimeFor(name: string): RuntimeAdapter     // throws on unknown (S55)
function toolLine(name: string, input: unknown): string // ≤140 chars, newlines flattened
function usageLine(t: Tokens | undefined): string | null // thousands separators
```

- `briefFile` is set when the brief is over 100 KB. The prompt then says
  `Read your brief from <path>.`

- [ ] **Step 1: Write the failing tests.**
  - S54: exact argv for Claude fresh and resume × read, docs and write,
    following the spec's runtime table and the verified flags in
    `runtime-verification.md`.
    - The brief goes on stdin.
    - `--append-system-prompt <role prompt>`.
    - `--settings` JSON carries `sandbox.enabled:true` and
      `failIfUnavailable:true`, with `allowWrite` as `[]`, `docs_paths` or
      `[checkout, ...writable]` depending on the access level.
    - A `network` grant opens network access.
  - S57/S60: the `success` fixture parses to tokens `{input:2, output:4,
    cache_read:10221, cache_write:14853}` and result `"ok"`.
  - S42: the resume fixture keeps the same session id.
  - S61: the `model_unavailable` fixture gives `errorKind
    "model_unavailable"`.
  - S62: inline JSONL "Prompt is too long" gives `context_exceeded`.
  - S63: a truncated last line is tolerated.
  - S64: view and `toolLine` behaviour per RT:478–565.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement it.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 7: Codex and OpenCode adapters and the worker env

**Files:**
- Create: `src/runtimes/codex.ts`, `src/runtimes/opencode.ts`,
  `src/runtimes/env.ts`
- Test: `test/runtimes/codex.test.ts`, `test/runtimes/opencode.test.ts`,
  `test/runtimes/env.test.ts`

**Interfaces:**
- Consumes: `RuntimeAdapter` (Task 6).
- Produces:
  `workerEnv(base: Record<string,string>, passthrough: string[], runId: string): Record<string,string>`,
  built from the Global Constraints allowlist.

- [ ] **Step 1: Write the failing tests.**
  - **Codex argv** per the spec's table: fresh uses `-s`; resume uses `-c
    sandbox_mode="…"`. Grants render as `-c
    sandbox_workspace_write.network_access=true` and
    `writable_roots=["…"]`, with quotes and backslashes escaped
    (RT:211–246). Empty grants add nothing. `--enable hooks
    --dangerously-bypass-hook-trust` appears only with `hooks`.
  - **Codex grants**: `canProvide("read", {network:true})` is false.
  - **Codex `docs`** uses the Task 1 permission profile if it was found
    possible. Otherwise it uses `workspace-write`, and
    `weakerConfinement("docs")` is non-null.
  - **Codex parsing** (S58, S60, S61, S63):
    - tokens are `input − cached_input`, with `cached_input` →
      `cache_read` and reasoning tokens counted as output;
    - non-object JSON lines are skipped.
  - **OpenCode argv** includes `--standalone`.
    `env.OPENCODE_CONFIG_CONTENT` parses to:
    - read: edit denied;
    - docs: edit `{"*":"deny", <each docs path>:"allow"}` and bash
      `deny`;
    - write: `{}`.
    `weakerConfinement` is non-null for every access level.
  - **OpenCode parsing**:
    - S59: tokens are summed across `multi_step`;
    - S61: an error before any `step_start` is `model_unavailable`;
      after one, it is `other`;
    - the v2 fixture with no `step_finish` tokens returns tokens of all
      0 and sets `needsExport: true` on `Parsed`.
  - **OpenCode export**: add `exportTokens(sessionId): Command` to the
    OpenCode adapter. It returns the Task 1 export command, and
    `parseExport(json): Tokens` reads `session-export.json`.
  - **Worker env** (S56, Review Focus 1): with `base` holding
    `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `CMUX_TUI_SOCKET`,
    `HERDR_PANE`, `ANTHROPIC_API_KEY`, `HOME` and `LC_ALL`, and
    passthrough `[ANTHROPIC_API_KEY]`, the result's keys are exactly
    `HOME`, `LC_ALL`, `ANTHROPIC_API_KEY` and `MAESTRO_RUN_ID`.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement it. Add `needsExport?: boolean` to `Parsed`
  in `runtime.ts`.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 8: Runner (`_run`)

**Files:**
- Create: `src/runner/run.ts`, `src/runner/procs.ts`
- Test: `test/runner/run.test.ts`, `test/helpers/fake-bin.ts`

**Interfaces:**
- Consumes: `Store` (Task 3), `runtimeFor` (Task 6), `workerEnv`
  (Task 7).
- Produces:
  - `runAttempt(o: {store: Store; runId: string; n: number; now: () => number; view?: NodeJS.WritableStream}): Promise<number>`,
    which resolves to the exit code;
  - `procStart(pid): string | null`, the `/proc/<pid>/stat` field 22;
  - `signalGroup(pgid, sig, expectStart): boolean`, which refuses to
    signal when the start time differs;
  - `stopAttempt(store, runId, n, reason, now): Promise<void>`, which sets
    `stop_requested_at` and sends TERM, then KILL after 1 s (if the pid is
    visible), and writes the exit itself after 2 s.
- Produces the test helper
  `fakeBin(dir, name, {byArgs?, stdout?, stderr?, status?, sleep?: number|"forever", trapTerm?: boolean}): void`.
  It writes a node script that logs argv and env as JSON lines to
  `<dir>/<name>.calls`.

- [ ] **Step 1: Write the failing tests**, with a real store in a tmp dir
  and fake bins.
  - S50: the argv runs in the attempt cwd, with exactly the attempt env,
    as a process-group leader (`pgid === pid`).
  - Log bytes equal the fake's stdout.
  - S48/S43: with `deadline_at` in the past, a `trapTerm`, `sleep:
    "forever"` fake is killed with its group (a grandchild `sleep` is gone
    too) within 1.5 s. The attempt's `stop_reason` is `"timeout"`.
  - S52: `stop_requested_at` set by another process kills the group, and
    `stop_reason` is kept.
  - S52: SIGHUP to the runner process kills the group.
  - S49: a nonexistent binary records an `exit_code` and does not hang.
  - Review Focus 5: `signalGroup` with a wrong `expectStart` returns false
    and does not signal.
  - The view stream gets `toolLine` output, and a view stream that throws
    does not change the exit code.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement it.
  - `spawn(argv[0], argv.slice(1), {cwd, env, detached: true, stdio:
    [stdinPipeOrIgnore, logFd, logFd]})`.
  - Write stdin, then close it.
  - Record pid, pgid and start time with `casAttempt`.
  - Poll every 250 ms.
  - Exit is a `casAttempt({exit_code: undefined}, …)`.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 9: Multiplexer interface, `none`, and dispatch launch/wait

**Files:**
- Create: `src/mux/mux.ts`, `src/mux/none.ts`, `src/dispatch/ids.ts`,
  `src/dispatch/launch.ts`, `src/dispatch/wait.ts`,
  `src/dispatch/report.ts`
- Test: `test/dispatch/launch-wait.test.ts`, `test/mux/none.test.ts`,
  `test/helpers/project.ts`

**Interfaces:**
- Consumes: Tasks 2–8.
- Produces:

```ts
class MuxUnavailable extends Error {}
interface Multiplexer { name: "none"|"cmux"; host(o: HostOpts): Promise<unknown>; alive(ref: unknown): Promise<boolean>;
                        close(ref: unknown): Promise<"closed"|"gone">; label(ref: unknown, text: string): Promise<void> }
type HostOpts = {runId: string; n: number; argv: string[]; cwd: string; env: Record<string,string>; label: string}
function noneMux(o: {runsDir: string}): Multiplexer
type Ctx = {cfg: Config; store: Store; mux: Multiplexer; probe: Probe; now: () => number; env: Record<string,string>; self: string[] /* argv prefix to invoke maestro */}
function newRunId(role: string, now: number): string
function dispatch(ctx: Ctx, o: {role: string; tier?: string; brief: string; label?: string; tags?: Record<string,string>;
                  timeoutMin?: number; cwd: string; detach: boolean}): Promise<{run_id: string} | Report>
function wait(ctx: Ctx, ids: string[], forSec?: number): Promise<{reports: Report[]; pending: string[]}>
type Report = { /* exactly the spec's Report JSON keys */ }
```

- [ ] **Step 1: Write the failing tests.**
  - The `test/helpers/project.ts` helper creates a tmp git repo with a
    `.maestro/config.yml` of six tiers (free-local … opus) and fake bins
    that replay the Shin fixtures.
  - S36: three `dispatch --detach`, then `wait` on all three, gives
    reports in the order asked.
  - S37: `wait(forSec: 1)` with a sleeping fake returns `pending` with
    that id.
  - S38: timeout: `status: "timeout"`.
  - S17–S23: a model-unavailable fixture on the first model gives attempt
    2 on the next model. The report's `attempts` has length 2, and `run_id`
    is unchanged.
  - S22: insert an attempt row with no `launched_at`; `wait` hosts it
    exactly once.
  - S39: waiting twice gives an identical report; an exit written late
    changes nothing.
  - S44/S45: with no pid after 60 s on the fake clock, the run is
    `never_started`.
  - S24: report keys equal the spec's list, in order.
  - S26: a 100,001-byte brief sets `briefFile`.
  - S27: an unknown id gives `result "unknown run"`.
  - S9: an unknown role throws before `host` is called.
  - Review Focus 4: a brief containing `\0` throws `UsageError`, and a
    brief starting with `--` reaches the fake only on stdin or in a file.
  - The `none` mux: `host` starts the runner with `setsid`, and `alive`
    reflects the store.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement following the spec's "Flow of dispatch".
  - On attempt end, `wait` calls `parse`. If `needsExport`, it runs the
    export command synchronously with a 10 s deadline.
  - Then it calls `after`, and either inserts attempt n+1 and hosts it, or
    concludes with `casRun({concluded_at: undefined}, …)`.
  - Cost is computed per attempt with `cost()`.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 10: Resume, stop, status and costs

**Files:**
- Create: `src/dispatch/resume.ts`, `src/dispatch/stop.ts`,
  `src/dispatch/status.ts`, `src/costs/table.ts`
- Test: `test/dispatch/resume-stop.test.ts`, `test/costs/table.test.ts`

**Interfaces:**
- Produces:

```ts
function resume(ctx: Ctx, o: {runId: string; brief: string; detach: boolean; timeoutMin?: number}): Promise<{run_id}|Report>
function stop(ctx: Ctx, ids: string[], reason?: string): Promise<{stopped: string[]; unknown: string[]}>
function status(ctx: Ctx, o: {ids?: string[]; active?: boolean}): Array<Omit<Report,"result">>
type CostRow = {group: string; tier: string; model: string; runs: number; tokens: Tokens; cost: number|null; saving: number|null}
function costRows(cfg: Config, store: Store, o: {since?: string; tags?: Record<string,string>; by: "tier"|"model"|`tag:${string}`}): CostRow[]
function costTable(rows: CostRow[], billing?: unknown): string
```

- [ ] **Step 1: Write the failing tests.**
  - S40: a resume keeps the tier, runtime and model, uses
    `--resume <sid>`, ignores the floor and reachability (fake probe all
    down), and sets `parent_run_id`.
  - S41: resuming an unknown run throws, and a resume that hits model
    unavailable is not rerun.
  - S47: `stop` with a reason ends with `status: "stopped"` and the
    reason in the report.
  - S30–S35: free tier cost 0; `saving` equals the reference price minus
    the cost; no reference price gives a blank saving; an unknown price
    shows "unknown"; `--tag` and `--since` filters; failed attempts are
    included.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement it.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 11: CLI

**Files:**
- Create: `src/cli/main.ts`, `src/cli/args.ts`, `src/cli/context.ts`
- Test: `test/cli/cli.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `main(argv: string[], io: {stdout, stderr, env, cwd}): Promise<number>`,
    returning the exit code;
  - `buildCtx(cwd, env, muxOverride?): Ctx`.
- `self` is `[process.execPath, <abs path of this main file>]`.

- [ ] **Step 1: Write the failing black-box tests.** These spawn
  `node src/cli/main.ts` in the helper project. Cover:
  - every command in the spec's CLI table;
  - JSON on stdout;
  - exit codes 0, 1, 2 and 3 for a matching case each;
  - `--brief -` reads stdin;
  - `--tag k=v` repeats;
  - `config check` prints each tier's reachability and the
    `weakerConfinement` warnings;
  - a bad flag exits 2 with usage on stderr.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement with `node:util` `parseArgs`. `_run` calls
  `runAttempt` and installs signal forwarding.
- [ ] **Step 4:** Run `npm test` and `npm run build`, then
  `node dist/cli/main.js config check` in the helper project, which exits
  0. Commit.

### Task 12: MCP server

**Files:**
- Create: `src/mcp/server.ts`, `src/mcp/tools.ts`
- Test: `test/mcp/server.test.ts`

**Interfaces:**
- Produces: `maestro mcp`, a stdio server with tools `dispatch`, `wait`,
  `resume`, `stop`, `status` and `costs`. Their zod input schemas mirror
  the CLI flags; each returns JSON text content plus
  `structuredContent`.
- `dispatch` always detaches.
- `wait` has `for` defaulting to 50 and capped at 110, and sends a
  progress notification every 10 s when the client sent a progress token.

- [ ] **Step 1: Write the failing test.** It spawns `node src/cli/main.ts
  mcp` in the helper project and speaks JSON-RPC over stdio (initialize,
  `tools/list`, then `tools/call` for `dispatch` → `wait` → `costs`).
  - `tools/list` returns exactly the six names.
  - `dispatch` returns `run_id`.
  - `wait` returns a report with `status: "done"`.
  - `wait` with `for: 500` is capped (a sleeping fake returns `pending`
    after ≤111 s); use a fake clock env hook so the test runs fast.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement with the `@modelcontextprotocol/server` stdio
  transport. Tools call the same `dispatch/` functions.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 13: Plugin, setup docs and this repo's config (milestone A gate)

**Files:**
- Create: `plugin/.claude-plugin/plugin.json`, `plugin/.mcp.json`
  (`{"mcpServers":{"maestro":{"command":"maestro","args":["mcp"]}}}`)
- Create: `plugin/skills/maestro-dispatch/SKILL.md`
- Create: `docs/setup.md`, `.maestro/config.yml`, `.maestro/roles/*.md`,
  `AGENTS.md`, `CLAUDE.md` (`@AGENTS.md`)
- Test: `test/config/repo-config.test.ts`

**Interfaces:**
- Consumes: `loadConfig` (Task 2).

- [ ] **Step 1: Write the failing test.** `loadConfig(repoRoot)` succeeds
  on this repo's `.maestro/config.yml`, with roles `explorer` (read),
  `reviewer` (read), `ts-writer` (write) and `docs-writer` (docs).
- [ ] **Step 2:** Write the config.
  - Tiers copy the developer's Shin ladder from `~/Code/shin/.agents/routing.yml`,
    in the new schema, with prices.
  - `multiplexer: none` until Task 17 lands.
  - `reference_tier: sonnet`.
- [ ] **Step 3:** Write `SKILL.md`, covering:
  - when to dispatch;
  - tier choice (role floor and default, the cheapest tier that fits);
  - always `dispatch`, then loop `wait` until `pending` is empty;
  - reading `fell_back_reason`;
  - `resume` for follow-ups;
  - `stop`.
  Write `docs/setup.md` with the Claude (`claude plugin install` /
  `.mcp.json`), Codex (`[mcp_servers.maestro]`) and OpenCode (`mcp`)
  registrations.
- [ ] **Step 4:** Write `AGENTS.md` rules:
  - from milestone B on, every implementation task is dispatched through
    the `maestro` MCP tools with this repo's roles;
  - native subagents only for exploration of under one minute;
  - commit attribution lines.
- [ ] **Step 5:** Run `npm test` (PASS), then `npm run build && npm link`
  so `maestro` is on PATH.
- [ ] **Step 6: Gate.** This is the only live check in the plan; it costs
  $0. From the repo, run `maestro dispatch explorer --tier free-cloud
  --brief-text "List the files in src/mux and say what each does."`
  Expected: `status: "done"`, a non-empty result, and tokens recorded.
  If it fails, fix the cause before milestone B. Commit.

---

## Milestone B: dispatched through Maestro

The controller runs every task below by calling the `maestro` MCP tools,
`dispatch` then `wait`: `ts-writer` implements, `reviewer` reviews. It
does not use native subagents.

### Task 14: Fake cmux

**Files:**
- Create: `test/helpers/fake-cmux.ts`, which writes an executable
  `cmux` script backed by a flock'd JSON state file
- Test: `test/helpers/fake-cmux.test.ts`

**Interfaces:**
- Produces: `fakeCmux(dir): {bin: string; state(): FakeCmuxState; closePane(id): void; freeze(): void}`.
- It implements `ping`, `identify`, `list-workspaces`, `run` (with
  `--new-workspace`, `--key`, `--pane`, `--cwd`, `--name`),
  `apply-layout`, `split`, `close-surface`, `close-workspace`,
  `process-info`, `rename-surface` and `notify`.
- It reproduces the observed exit codes and messages in
  `docs/research/2026-10-16-cmux-0.1.0-adapter-probe.md`:
  - a non-UUID key fails, and closed keys are tombstoned;
  - `unknown surface N`, exit 1;
  - exit 3 when frozen or with no socket;
  - a screen is deleted with its last pane;
  - `run` really spawns its argv and records the pid.
- It logs every call with its argv and env.

- [ ] **Step 1:** Write tests for each verb's observed output.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement it.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 15: Live view in the runner's stdout

**Files:**
- Modify: `src/runner/run.ts` to tail the log and render `view()` lines to
  stdout when stdout is a TTY or `MAESTRO_VIEW=1`
- Test: `test/runner/view.test.ts`

- [ ] **Step 1:** Write the failing tests (S64, DI:761–804):
  - the pane output shows tool lines, messages and a usage line;
  - the log stays byte-identical to the fake's stdout;
  - an unknown runtime prints only the start and exit lines;
  - a throwing view does not change the exit code.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement it.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 16: Pane registry

**Files:**
- Create: `src/store/panes.ts`, and add a `panes` table migration
- Test: `test/store/panes.test.ts`

**Interfaces:**
- Produces `PaneRegistry`:
  - `claim(mux, runId, n, listLive: () => Promise<LivePane[]>, create: (screen: string) => Promise<LivePane>): Promise<LivePane>`;
  - `release(mux, ref)`.
- `LivePane = {ref: unknown; screen: string; createdAt: number}`.
- Rules (S65–S70):
  - reuse a pane whose run has concluded;
  - up to four per screen, then `workers-2`, `workers-3`, …;
  - registered panes not in `listLive` are dropped;
  - panes from an earlier session count as busy;
  - the claim happens inside `store.tx`.

- [ ] **Step 1:** Write the failing tests for S65–S70, plus Review
  Focus 3: five concurrent claims across processes get five distinct
  panes.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement it.
- [ ] **Step 4:** Run and expect PASS. Commit.

### Task 17: cmux adapter

**Files:**
- Create: `src/mux/cmux.ts`, `src/mux/cmux-errors.ts`
- Test: `test/mux/cmux.test.ts`, which uses the fake cmux from Task 14

**Interfaces:**
- Consumes: `PaneRegistry` (Task 16), `store.muxState`.
- Produces:
  `cmuxMux(o: {store: Store; bin?: string; session?: string /* "maestro" */; env: Record<string,string>; now}): Multiplexer`.
- Produces:
  `classify(exit: number, stderr: string): "ok" | "gone" | "unavailable" | "error"`,
  where `/^unknown surface \d+/` means gone, and exit 3 or a timeout means
  unavailable.

- [ ] **Step 1: Write the failing tests**, following the spec's cmux
  section.
  - Every call has `--socket <XDG_RUNTIME_DIR>/cmux-tui-<uid>/maestro.sock`.
  - Review Focus 1: no call env contains `CMUX_TUI_SOCKET` or
    `CMUX_MUX_SOCKET`.
  - With the server absent, it is started via `setsid env -i HOME PATH
    TERM XDG_RUNTIME_DIR`.
  - The workspace key is a random lowercase UUID stored in `muxState`; a
    tombstoned or unknown workspace gets a new key.
  - `host` runs `split`, then `run --pane NEW --cwd … --name "<role>@<tier>: <label>" -- env -i K=V… argv`,
    then `close-surface` on the split shell.
  - A missing `workers` screen is recreated via `apply-layout`.
  - `alive`: true, false on `unknown surface`; a frozen server throws
    `MuxUnavailable`, and `wait` keeps waiting.
  - S53: `closePane` in the fake mid-run makes the runner (HUP) kill the
    group, and the run reports `error` with "pane closed".
  - Every call is killed after 12 s.
  - S71: the label is `role@tier: label`, and a failed label is
    swallowed.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement it. Wire `multiplexer: cmux` and `--mux cmux`
  into `buildCtx` (Task 11).
- [ ] **Step 4:** Run and expect PASS. Change this repo's
  `.maestro/config.yml` to `multiplexer: cmux`. Commit.

### Task 18: Final review and docs

- [ ] **Step 1:** Run `npm test` and `npm run typecheck`. Every scenario
  S1–S74 must map to a named test; list any gaps and add tests for them.
- [ ] **Step 2:** Dispatch `reviewer` at `sol` with the whole diff and the
  spec, and fix what it finds through `ts-writer`.
- [ ] **Step 3:** Write a `README.md` covering install, `.maestro/config.yml`,
  the CLI table and MCP setup, pointing at `docs/setup.md`. Commit.
