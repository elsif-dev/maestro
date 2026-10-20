# Maestro pull request Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `pull-request` plugin skill plus `pr_create`, `pr_watch` and `pr_rerun` tools that open a PR, watch its checks with a non-LLM Maestro run, and drive capped fix rounds.

**Architecture:** `src/pr/` holds a GitHub PR client over the tracker's existing `gh api` call (extracted into a shared helper), pure check/log logic, per-worktree PR state in `muxState`, and a watch loop run by `maestro _pr-poll`. `startWatch` records a run with role `pr-watch` and runtime `watch` and hosts it through the existing `hostAttempt`, so `wait`, `stop`, `status`, panes and finish notices work unchanged.

**Tech Stack:** Node ≥24.16 ESM, erasable TypeScript, `node:test`, `zod`, `@modelcontextprotocol/server`, `gh api` via `execFile`.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-pull-request-design.md`

## Global Constraints

- Node `>=24.16`, ESM. Erasable TypeScript only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- Runtime deps only `yaml`, `zod`, `@modelcontextprotocol/server`. No new dependencies.
- Only `src/config/` and `src/runner/` read `process.env`; everything else takes `env` as an argument. (`src/cli/main.ts` already passes `io.env`.)
- Tests never call a real `gh`, model CLI or mux. Use `test/helpers/fake-gh.ts`, `noneMux`/`inertMux`, and a local bare repo for `origin`.
- Work test first. Run with `npm test`; also `npm run typecheck`.
- Never force-push. Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions` or `danger-full-access`.
- Config defaults: `pr.max_rounds: 3`, `pr.rerun_cap: 1`, `pr.max_passes: 3`, `pr.interval_s: 30`, `pr.appear_s: 600`.
- Verdicts are exactly: `green`, `red`, `merged`, `closed`, `head_moved`, `no_checks`, `error`.
- Commit messages end with the two attribution lines from AGENTS.md / the session.

## Review Focus

1. **`gh pr checks`-style pending vs. failing exit codes:** the client must read JSON bodies, never infer state from a non-zero exit other than via `classify`. Pinned in Task 3 (`fetch checks ignores... `) and Task 6 (transient backoff).
2. **Checks that appear late or re-run (same name twice on one SHA):** only the latest check run per name counts. Pinned in Task 2 (`latest run per name wins`).
3. **The cap boundary:** the third pushed fix round must still be watchable; the fourth is refused. Pinned in Task 7 (`pr_watch allows round 3 and refuses round 4`).
4. **Huge or binary job logs:** trimming must cap output and never throw on non-UTF-8. Pinned in Task 2 (`trimLog caps at 2000 lines`).
5. **`pr_create` on a branch that already has an open PR and a body already containing `Closes #N`:** no duplicate line, no second issue comment. Pinned in Task 5 (`reuse does not duplicate Closes or comment`).

---

### Task 1: Shared `gh api` helper

**Files:**
- Create: `src/tracker/gh-api.ts`
- Modify: `src/tracker/github.ts` (replace the body of `call` with the helper)
- Test: `test/tracker/gh-api.test.ts`

**Interfaces:**
- Produces: `ghApi(o: { bin?: string; env: Record<string, string>; timeoutMs?: number }, args: string[], input?: unknown): Promise<string>` — runs `<bin> api -H "Accept: application/vnd.github+json" ...args`, writes `JSON.stringify(input)` to stdin when given, returns raw stdout. Errors exactly as `github.ts` throws today: `TrackerUnavailable` for `unavailable`, else `TrackerError(kind, message)` with `stdout` attached. Default `timeoutMs` 15000.
- Produces: `ghJson(o, args, input?): Promise<any>` — `ghApi` then `JSON.parse` (empty stdout → `{}`).

- [ ] **Step 1: Write the failing tests** in `test/tracker/gh-api.test.ts` using `fakeGh`:
  - `ghJson returns parsed body` — `GET user` returns `{ login: "me" }`.
  - `ghApi returns raw text` — `GET user` stdout parses to the same object (string compare after `JSON.parse`).
  - `logged-out gh is TrackerUnavailable` — state `{ loggedOut: true }`, `assert.rejects(..., TrackerUnavailable)`.
  - `404 is TrackerError not_found` — `GET repos/o/r/issues/999`, `code === "not_found"`.
- [ ] **Step 2: Run** `node --test test/tracker/gh-api.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** `gh-api.ts` by moving the `execFile` block from `github.ts` `call`; make `call` delegate to `ghJson({ bin, env: o.env }, args, input)`.
- [ ] **Step 4: Run** `node --test test/tracker/` and `npm run typecheck` — PASS, existing tracker tests unchanged.
- [ ] **Step 5: Commit** `tracker: extract the shared gh api helper`.

### Task 2: Pure check verdicts and log trimming

**Files:**
- Create: `src/pr/checks.ts`, `src/pr/logs.ts`
- Test: `test/pr/checks.test.ts`, `test/pr/logs.test.ts`

**Interfaces:**
- Produces (`checks.ts`):
  - `type Check = { name: string; state: "pass" | "fail" | "pending"; conclusion: string; url: string; job_id?: number; workflow_run?: number; started_at?: string }`
  - `type Verdict = "green" | "red" | "merged" | "closed" | "head_moved" | "no_checks" | "error"`
  - `fromCheckRun(r: { name: string; status: string; conclusion: string | null; details_url: string | null; html_url: string; started_at?: string | null }): Check` — buckets per spec (pass: `success|neutral|skipped`; fail: `failure|timed_out|cancelled|action_required|startup_failure`; else pending). Parses `job_id` and `workflow_run` from a `details_url`/`html_url` matching `/actions/runs/(\d+)/job(?:s)?/(\d+)`.
  - `fromStatus(s: { context: string; state: string; target_url: string | null }): Check` — `success` pass; `failure|error` fail; else pending.
  - `latest(checks: Check[]): Check[]` — one per name, the latest `started_at` (stable for ties: last in input).
  - `judge(checks: Check[], o: { elapsedMs: number; appearMs: number }): "green" | "red" | "no_checks" | "pending"`.
- Produces (`logs.ts`): `trimLog(text: string): string` — last 400 lines plus earlier lines matching `/error|fail|✗|Error:/i`, in original order, capped at 2000 lines total (keep the tail when over).

- [ ] **Step 1: Write failing tests:**
  - `fromCheckRun buckets conclusions` — table over every spec conclusion plus `status: "in_progress", conclusion: null` → pending.
  - `fromCheckRun parses actions ids` — `details_url: "https://github.com/o/r/actions/runs/456/job/789"` → `workflow_run: 456, job_id: 789`; non-Actions URL → both undefined.
  - `fromStatus buckets states` — `error` → fail, `pending` → pending.
  - `latest run per name wins` — two `test` checks, older fail and newer pass → one pass.
  - `judge fails early` — one fail plus one pending → `"red"`.
  - `judge green needs at least one check` — `[]` with `elapsedMs < appearMs` → `"pending"`; with `elapsedMs >= appearMs` → `"no_checks"`; all pass → `"green"`.
  - `trimLog keeps tail and error lines` — 1000 lines with `Error: boom` at line 10 → output contains `Error: boom` and the last 400 lines, length 401.
  - `trimLog caps at 2000 lines` — 5000 lines all matching `fail` → 2000 lines, last line equals input's last line.
- [ ] **Step 2: Run** `node --test test/pr/` — FAIL.
- [ ] **Step 3: Implement** both files.
- [ ] **Step 4: Run** `node --test test/pr/` — PASS.
- [ ] **Step 5: Commit** `pr: check verdicts and log trimming`.

### Task 3: Fake gh PR routes and the PR client

**Files:**
- Modify: `test/helpers/fake-gh.ts` (state and routes), `test/helpers/fake-gh.test.ts`
- Create: `src/pr/github-pr.ts`
- Test: `test/pr/github-pr.test.ts`

**Interfaces:**
- Fake state additions to `FakeGhState`:
  - `defaultBranch?: string` (default `"main"`), served by `GET repos/o/r`.
  - `pulls?: FakeGhPull[]` with `FakeGhPull = { number: number; head: string; base: string; title: string; body: string; state: "open" | "closed"; merged: boolean; sha: string; review_decision?: string | null }`.
  - `checks?: Record<string, FakeGhCheckRun[][]>` — per SHA, a **script of snapshots**; each `GET repos/o/r/commits/:sha/check-runs` returns the current snapshot and advances (the last snapshot repeats). `FakeGhCheckRun` mirrors GitHub's `{ name, status, conclusion, details_url, html_url, started_at }`.
  - `statuses?: Record<string, { context: string; state: string; target_url: string | null }[]>`.
  - `jobLogs?: Record<string, string>` keyed by job id; `GET repos/o/r/actions/jobs/:id/logs` returns raw text.
  - `reruns?: number[]` recording `POST repos/o/r/actions/runs/:id/rerun-failed-jobs`.
  - `failOnce?: { path: string; stderr: string; exit: number }` — next call whose path starts with `path` fails once (for backoff tests).
  - Routes: `GET repos/o/r/pulls?head=o:<branch>&state=open`, `POST repos/o/r/pulls`, `PATCH repos/o/r/pulls/:n`, `GET repos/o/r/pulls/:n` (returns `{ number, html_url, state, merged, head: { sha, ref }, base: { ref }, title, body }`), the GraphQL `reviewDecision` query (returns `review_decision ?? null`).
- Produces (`github-pr.ts`): `prClient(o: { repo: string; env: Record<string, string>; bin?: string })` returning:
  - `defaultBranch(): Promise<string>`
  - `findOpen(branch: string): Promise<Pull | null>`
  - `create(o: { head: string; base: string; title: string; body: string; draft?: boolean }): Promise<Pull>`
  - `update(n: number, patch: { title?: string; body?: string }): Promise<Pull>`
  - `get(n: number): Promise<Pull>`
  - `reviewDecision(n: number): Promise<string | null>`
  - `checks(sha: string): Promise<Check[]>` — paginated check runs (`--paginate --slurp`) mapped with `fromCheckRun`, plus statuses with `fromStatus`, then `latest`.
  - `jobLog(jobId: number): Promise<string>` — raw via `ghApi`.
  - `rerunFailed(workflowRun: number): Promise<void>`
  - `type Pull = { number: number; url: string; state: "open" | "closed"; merged: boolean; head: string; branch: string; base: string; title: string; body: string }`
- Consumes: `ghApi`, `ghJson` (Task 1); `Check`, `fromCheckRun`, `fromStatus`, `latest` (Task 2).

- [ ] **Step 1: Write failing tests** in `test/pr/github-pr.test.ts`:
  - `create then findOpen returns the same PR` — `number`, `url`, `branch`, `base` match.
  - `get reports merged` — fake pull `{ merged: true, state: "closed" }` → `merged === true`.
  - `checks advances the scripted snapshot` — two snapshots for sha `abc` (pending, then failure): first call `state` pending, second fail.
  - `checks merges statuses` — one check run pass plus one status `error` → two checks, one fail.
  - `fetch checks ignores gh exit code semantics` — a snapshot with a pending check returns normally (no throw).
  - `jobLog returns raw text` — `jobLogs: { "789": "line1\nError: x" }`.
  - `rerunFailed posts` — `state().reruns` deep-equals `[456]`.
  - `defaultBranch` — `defaultBranch: "trunk"` → `"trunk"`.
  - Extend `fake-gh.test.ts`: `failOnce` fails exactly one matching call.
- [ ] **Step 2: Run** `node --test test/pr/github-pr.test.ts test/helpers/fake-gh.test.ts` — FAIL.
- [ ] **Step 3: Implement** fake routes, then `github-pr.ts`.
- [ ] **Step 4: Run** the same — PASS; `node --test test/tracker/` still PASS.
- [ ] **Step 5: Commit** `pr: GitHub PR client and fake gh routes`.

### Task 4: `pr:` config and per-worktree PR state

**Files:**
- Modify: `src/config/schema.ts` (optional `pr` object; reject a tier named `watch`)
- Create: `src/pr/state.ts`
- Test: `test/config/load.test.ts` (add cases), `test/pr/state.test.ts`

**Interfaces:**
- Produces: `Config["pr"]` = `{ max_rounds: number; rerun_cap: number; max_passes: number; interval_s: number; appear_s: number }`, always present after load with the Global Constraints defaults; each a positive integer.
- Produces (`state.ts`):
  - `type PrState = { number: number; url: string; branch: string; base: string; rounds: number; reruns: Record<string, number>; watched_head?: string }`
  - `readPr(store: Store, worktree: string): PrState | undefined` — `muxState.get("pr", worktree)`, `undefined` on bad JSON.
  - `writePr(store: Store, worktree: string, s: PrState): void`
  - `worktreeOf(cwd: string, env: Record<string, string>): string` — `git rev-parse --show-toplevel` (UsageError `not in a git checkout` otherwise).

- [ ] **Step 1: Write failing tests:**
  - `pr defaults` — a config with no `pr:` loads with `{ max_rounds: 3, rerun_cap: 1, max_passes: 3, interval_s: 30, appear_s: 600 }`.
  - `pr overrides` — `pr: { max_rounds: 5 }` keeps other defaults.
  - `pr rejects zero` — `pr: { interval_s: 0 }` → ConfigError mentioning `pr.interval_s`.
  - `tier named watch is reserved` — ConfigError `tier name watch is reserved`.
  - `readPr round-trips writePr`; `readPr tolerates bad JSON` → `undefined`.
- [ ] **Step 2: Run** `node --test test/config/load.test.ts test/pr/state.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS; `npm run typecheck` PASS.
- [ ] **Step 5: Commit** `pr: config block and per-worktree PR state`.

### Task 5: `pr_create`

**Files:**
- Create: `src/pr/create.ts`
- Modify: `src/mcp/tools.ts` (tool `pr_create`), `src/cli/main.ts` (`maestro pr create`)
- Test: `test/pr/create.test.ts`, `test/mcp/server.test.ts` (tool listed), `test/cli/cli.test.ts` (one CLI case)

**Interfaces:**
- Consumes: `prClient` (Task 3); `readPr`, `writePr`, `worktreeOf` (Task 4); `trackerFor` and the saved worktree state `muxState.get("worktree", path)` whose JSON may carry `issue`; `git`, `headOf` from `src/worktree/worktree.ts`; `repoFromRemote`.
- Produces: `prCreate(ctx: Ctx, o: { cwd: string; title: string; body: string; base?: string; draft?: boolean; bin?: string }): Promise<{ number: number; url: string; created: boolean; head: string }>`
  - Repo: `cfg.issue_tracker?.repo` else `repoFromRemote(origin)`; UsageError `no GitHub origin remote` otherwise.
  - Refusals (UsageError): `uncommitted changes in <path>` (`git status --porcelain` non-empty, ignoring `cfg.worktree_links` paths), `detached HEAD`, `no commits ahead of <base>` (`git rev-list --count origin/<base>..HEAD` after `git fetch origin <base>` is `0`).
  - Push: `git push -u origin <branch>` (never `--force`).
  - Body: when saved worktree state has `issue` `#N` and the body has no line matching `/^Closes #N$/m`, append `\n\nCloses #N`. Comment `PR opened: <url>` on the issue only when the PR was created (not on reuse).
  - State: new PR → `{ rounds: 0, reruns: {} }`; reused → keep existing `rounds`/`reruns`.
- MCP input: `{ title: string; body: string; base?: string; draft?: boolean; cwd?: string }`. CLI: `maestro pr create --title T (--body B | --body-file F) [--base B] [--draft]`, prints the JSON.

- [ ] **Step 1: Write failing tests** in `test/pr/create.test.ts` (project via `makeProject`, `fakeGh(p.binDir, …)`, a bare repo at `<root>/origin.git` set as `origin` with `main` pushed, and a feature branch with one commit):
  - `creates a PR and pushes the branch` — `created === true`; `git ls-remote origin <branch>` lists HEAD; fake pull `base === "main"`.
  - `appends Closes and comments on the linked issue` — saved worktree state `{ …, issue: "#7" }`, fake issue 7 exists → body ends with `Closes #7`; issue 7 comments include `PR opened: <url>`.
  - `reuse does not duplicate Closes or comment` — call twice → `created === false` second time; body contains `Closes #7` exactly once; issue 7 has exactly one `PR opened` comment.
  - `reuse keeps rounds` — `writePr` with `rounds: 2` before second call → still `2`.
  - `refuses uncommitted changes`, `refuses no commits ahead` — `assert.rejects(..., UsageError)` with the spec messages.
  - `never force-pushes` — after a first `prCreate`, amend the branch's commit locally and call `prCreate` again → rejects with a message containing `rejected`; `git ls-remote origin <branch>` still shows the first commit.
- [ ] **Step 2: Run** `node --test test/pr/create.test.ts` — FAIL.
- [ ] **Step 3: Implement** `create.ts`, the MCP tool (wrapped in `guarded`) and the CLI subcommand.
- [ ] **Step 4: Run** `node --test test/pr/ test/mcp/ test/cli/` — PASS.
- [ ] **Step 5: Commit** `pr: pr_create opens or reuses a PR for the worktree branch`.

### Task 6: The poll loop (`maestro _pr-poll`)

**Files:**
- Create: `src/pr/poll.ts`
- Modify: `src/cli/main.ts` (hidden `_pr-poll`)
- Test: `test/pr/poll.test.ts`

**Interfaces:**
- Consumes: `prClient` (Task 3), `judge`, `Check`, `Verdict` (Task 2), `trimLog` (Task 2).
- Produces:
  - `type VerdictReport = { verdict: Verdict; pr: number; url: string; head: string; checks: { name: string; conclusion: string; url: string; log?: string; workflow_run?: number; base?: "pass" | "fail" | "none" }[]; pending: string[]; review_decision: string | null; message?: string }`
  - `poll(o: { client: ReturnType<typeof prClient>; pr: number; head: string; intervalMs: number; appearMs: number; logDir: string; logPrefix: string; now: () => number; sleep: (ms: number) => Promise<void>; emit: (line: object) => void }): Promise<VerdictReport>`
  - Each tick emits `{ type: "tick", at, pass, fail, pending }`; the CLI prints every emitted object and finally `{ type: "verdict", ...report }` as JSON lines on stdout.
  - Tick order per spec: `get(pr)` → merged/closed → head ≠ `head` → `head_moved` → `checks(head)` → `judge`. `red` includes every failed check; failed checks with `job_id` get `jobLog` → `trimLog` → written to `<logDir>/<logPrefix>.<job_id>.log` (`log` is that path relative to the main checkout); every failed check gets `base` from `checks(<sha of base branch head>)` (`GET repos/:r/commits/<base>` → sha; name missing → `"none"`).
  - Transient errors (`TrackerUnavailable`, `TrackerError` with code `rate_limited`, or a message matching `/HTTP 5\d\d/`) sleep with doubling backoff starting at `intervalMs`, capped at 300000, then retry. Any other error → `verdict: "error"` with `message`.
  - `review_decision` from `reviewDecision(pr)` on every terminal verdict except `error`.
- CLI: `maestro _pr-poll --repo o/r --pr N --head SHA --interval S --appear S --log-prefix P`; exit 0 except for `error` (exit 1).

- [ ] **Step 1: Write failing tests** (fake clock: `now` advances by each `sleep` ms; `sleep` resolves immediately):
  - `green after pending` — snapshots pending → pass → `verdict: "green"`, two ticks emitted.
  - `red saves trimmed log and base state` — failure with job 789 and `jobLogs["789"]`; base branch head sha has the same check passing → `checks[0].log` file exists and contains `Error:`; `checks[0].base === "pass"`.
  - `red lists still-pending checks` — one fail, one pending → `pending` deep-equals `["lint"]`.
  - `merged and closed end the loop` — `merged: true` → `"merged"`; `state: "closed", merged: false` → `"closed"`.
  - `head moved` — fake pull `sha` ≠ `head` → `"head_moved"`.
  - `no checks after appear window` — no snapshots, `appearMs: 60000`, `intervalMs: 30000` → `"no_checks"` after 3 ticks.
  - `transient error backs off and retries` — `failOnce` rate limit on `repos/o/r/pulls/`, `intervalMs: 30000` → the first recorded sleep is `30000` and the verdict is still `green`.
  - `auth failure is an error verdict` — `loggedOut: true` → `verdict: "error"`, `message` mentions `auth login`.
  - `review decision is reported` — `review_decision: "CHANGES_REQUESTED"` on a green PR.
- [ ] **Step 2: Run** `node --test test/pr/poll.test.ts` — FAIL.
- [ ] **Step 3: Implement** `poll.ts` and the `_pr-poll` CLI case (build `prClient` from `--repo` and `io.env`; `sleep` via `node:timers/promises`).
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `pr: the watch poll loop`.

### Task 7: `watch` runtime, `startWatch`, `pr_watch`

**Files:**
- Create: `src/runtimes/watch.ts`, `src/pr/watch.ts`
- Modify: `src/runtimes/index.ts` (register `watch`), `src/config/schema.ts` (widen the `Runtime` *type* to include `"watch"` without adding it to `RUNTIMES`, so user tiers cannot pick it), `src/mcp/tools.ts` (`pr_watch`), `src/cli/main.ts` (`maestro pr watch`)
- Test: `test/runtimes/watch.test.ts`, `test/pr/watch.test.ts`

**Interfaces:**
- Produces (`runtimes/watch.ts`): `watch: RuntimeAdapter` with
  - `command(spec)` → `{ argv: [spec.inbox!.node, spec.inbox!.main, "_pr-poll", ...JSON.parse(spec.brief).argv], env: {} }` — the brief is `JSON.stringify({ argv: [...] })` written by `startWatch`.
  - `parse(jsonl)` → last line with `type === "verdict"`: `{ isError: verdict === "error", result: JSON.stringify(report without type), tokens: zero, model: "gh" }`; no verdict line → `{ isError: true, result: "watch ended without a verdict", tokens: zero }`.
  - `view(event)` → `tick` events render `checks: <pass> pass, <fail> fail, <pending> pending`; verdict → `verdict: <verdict>`.
  - `canProvide` → `true`; `promptCountsTowardContext` `false`; `weakerConfinement` and `grantWarning` → `null`.
- Produces (`pr/watch.ts`): `startWatch(ctx: Ctx, o: { cwd: string; intervalS?: number; appearS?: number; timeoutMin?: number }): Promise<{ run_id: string; round: number }>`
  - Reads PR state for `worktreeOf(cwd)`; UsageError `no PR for this worktree; run pr_create first` when missing.
  - Round counting: `head = headOf(worktree)`; if `watched_head` is set and differs, `rounds + 1`. If that new count `> cfg.pr.max_rounds` → UsageError `cap reached: <max_rounds> fix rounds` and state unchanged. Otherwise write `{ rounds, watched_head: head }`.
  - Records `Run` `{ role: "pr-watch", requested_tier: "watch", label: "PR #<n>", cwd: worktree, checkout: worktree, timeout_s from timeoutMin ?? cfg.default_timeout_min, brief_path: <runsDir>/<id>.brief.md }` and one `Attempt` `{ tier: "watch", runtime: "watch", model: "gh", argv: watch.command(...).argv, env: workerEnv(ctx.env, [...cfg.env_passthrough, "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST"], id), mux: ctx.mux.name, log_path: <runsDir>/<id>.1.jsonl }` in one `store.tx`; no token is minted. Then `hostAttempt`; on host failure `concludeHostFailure` and rethrow (as `dispatch` does).
  - Poll argv: `--repo <repo> --pr <n> --head <head> --interval <s> --appear <s> --log-prefix <run id>`, defaults from `cfg.pr`.
- MCP `pr_watch` input `{ interval_s?, appear_s?, timeout_min?, cwd? }` → `{ run_id, round }`. CLI `maestro pr watch [--interval S] [--appear S] [--timeout M]`.
- Consumes: `hostAttempt`, `concludeHostFailure`, `runsDir`, `type Ctx` from `src/dispatch/launch.ts`; `newRunId`; `workerEnv`; Task 4 state; Task 6 CLI.

- [ ] **Step 1: Write failing tests:**
  - `runtimes/watch.test.ts`: `parse takes the last verdict line`; `parse without verdict is an error`; `error verdict sets isError`; `command prefixes _pr-poll`.
  - `pr/watch.test.ts` (integration: `makeProject`, `fakeGh(p.binDir, …)` so `gh` resolves on `PATH`, `ctx = p.ctx({ self: [process.execPath, MAIN] })`, `noneMux`, a PR state written with `writePr`):
    - `wait returns a green verdict report` — scripted pass snapshot → `wait(ctx, [run_id])` report `status === "done"`, `role === "pr-watch"`, `JSON.parse(result).verdict === "green"`, `cost_usd === 0`.
    - `wait returns red with a saved log` — `JSON.parse(result).checks[0].log` exists on disk.
    - `stop ends a running watch` — endless pending snapshot; `stop(ctx, run_id)` then `wait` → `status === "stopped"`.
    - `pr_watch allows round 3 and refuses round 4` — with `max_rounds: 3`, make a new commit before each of 4 watches after the first → rounds 1, 2, 3 succeed; the 4th rejects `cap reached: 3 fix rounds` and `readPr(...).rounds === 3`.
    - `same head does not count a round` — two watches on the same HEAD → `round === 0` both times.
    - `no PR state is refused`.
- [ ] **Step 2: Run** `node --test test/runtimes/watch.test.ts test/pr/watch.test.ts` — FAIL.
- [ ] **Step 3: Implement** adapter, `startWatch`, MCP tool, CLI.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck` — PASS (no regressions in dispatch/wait tests).
- [ ] **Step 5: Commit** `pr: watch runs and pr_watch`.

### Task 8: `pr_rerun`

**Files:**
- Create: `src/pr/rerun.ts`
- Modify: `src/mcp/tools.ts` (`pr_rerun`), `src/cli/main.ts` (`maestro pr rerun <check>`)
- Test: `test/pr/rerun.test.ts`

**Interfaces:**
- Consumes: `prClient` (`get`, `checks`, `rerunFailed`), Task 4 state, `cfg.pr.rerun_cap`.
- Produces: `prRerun(ctx: Ctx, o: { cwd: string; check: string; bin?: string }): Promise<{ check: string; workflow_run: number; reruns: number }>`
  - Finds the check by name on the PR's current head; UsageError `no failed check named <check>` when absent or not failed; `<check> is not a GitHub Actions check` when it has no `workflow_run`; `rerun cap reached for <check>` when `reruns[check] >= rerun_cap` (state unchanged).
  - Calls `rerunFailed(workflow_run)`, then increments `reruns[check]`.

- [ ] **Step 1: Write failing tests:** `reruns a failed actions check` (fake `reruns` deep-equals `[456]`, state `reruns.test === 1`); `second rerun hits the cap`; `non-actions check refused`; `passing check refused`.
- [ ] **Step 2: Run** `node --test test/pr/rerun.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test test/pr/ test/mcp/` — PASS.
- [ ] **Step 5: Commit** `pr: pr_rerun with a per-check cap`.

### Task 9: The `pull-request` skill

**Files:**
- Create: `plugin/skills/pull-request/SKILL.md`
- Modify: `plugin/skills/maestro-dispatch/SKILL.md` (one line pointing to `pull-request` for opening PRs), `README.md` or docs listing skills if one exists (check `grep -rn "maestro-dispatch" docs README.md`)

**Interfaces:**
- Consumes: MCP tools `pr_create`, `pr_watch`, `pr_rerun`, `wait`, `dispatch`, `resume`, `issue_create`; config `pr.max_passes`.

- [ ] **Step 1: Write the skill** following the spec's "The skill" section verbatim in substance:
  - Frontmatter `name: pull-request`, `description: Use when a feature branch in a Maestro worktree is ready for a pull request, or when its PR checks are failing and need fixing.`
  - Sections: Create, Watch, Verdicts (one bullet per verdict with its ending line), Triage (base broken / not ours / flaky / ours, with the rerun-once rule and filing confirmed flakes with label `flaky`), Fix round (`dev` brief template: check name, log path, failing lines, "reproduce locally first; fix the root cause; never skip, disable or weaken tests", then `reviewer`, `resume` up to `max_passes`, commit `fix(ci): <check>`, push without force, `pr_watch`), Needs input (ask the user with the question tool; end `needs input: <why>`), Rules (never force-push, never edit PR state by hand, never print whole logs into context — grep the saved log, every invocation ends on exactly one `result:` / `needs input:` / `failed:` line).
- [ ] **Step 2: Pressure-check by hand** with superpowers:writing-skills: run a fresh subagent with the skill against the scenario "the `test` check failed twice after one rerun and rounds = 3" and confirm it ends `needs input:` without dispatching `dev` or rerunning. Record the result in the commit message body.
- [ ] **Step 3: Run** `npm test` — PASS (no code changes; confirms nothing else broke).
- [ ] **Step 4: Commit** `skills: pull-request skill`.
