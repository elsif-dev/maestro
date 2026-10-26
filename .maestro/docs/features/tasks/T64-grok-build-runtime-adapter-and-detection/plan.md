# Build Plan: Grok Build runtime: adapter and detection

**Status:** Approved
**Task:** T64 Grok Build runtime: adapter and detection (#64)
**PRD:** none — issue #64@3952bbf643c77f04f78ef90725218cb422bf2d06 supplies the decisions and acceptance criteria
**QA plan:** qa-plan.md@16c194749b9a67c698933aac8a9937ed5f027fb3
**User-visible:** no — this adds a runtime adapter, configuration, CLI/report plumbing, and documentation without a new UI or user-facing QA scenario

## Global constraints

- Work test first. Task 1's original tests are already uncommitted in this worktree; amend Task 1 with the new failing guard tests and revised S15 assertions before implementation starts. Every implementation task runs `npm run typecheck` and `npm run build` after its edits, then focused tests with `npm run test:file -- <files>`; report any expected failure caused by unfinished dependent tasks. Task 7 must get `npm run typecheck`, `npm run build`, and `npm run test:quiet` green in CI order and read each result before claiming success. Tests use fixtures and `fakeBin` only, never the real `grok`, a real model, or a real cmux session.
- Use Node >=24.16, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), and `.ts` suffixes on relative imports. Add no dependencies. Only `src/config/` and `src/runner/` may read `process.env`; the out-of-process OpenCode plugin keeps its existing exception.
- Never emit `--always-approve`, `bypassPermissions`, `--sandbox off`, or `--sandbox devbox`. Grok's `dontAsk` mode is paired with the selected kernel sandbox; docs access additionally requires a Maestro PreToolUse guard. Preserve existing Claude, Codex, and OpenCode behavior.
- Verified facts come from issue #64 and the local spike samples, plus the controller's Grok 1.0.70 docs-access spike: headless edits were auto-approved despite `dontAsk` and `--allow 'Edit(docs/**)'`; a broad deny overrode the docs allow; a PreToolUse JSON deny blocked `write`, `search_replace`, and shell calls. Docs confinement cannot be expressed with Grok allow/deny rules. Only the unknown-model error wording is verified live; treat rate-limit, authentication, and context wording as assumptions, with tolerant classification tests rather than exact strings. Grok `Stop` fired twice in the spike, so hook consumers must remain idempotent. `/tmp` writability under `--sandbox read-only` is UNVERIFIED in the live spike; warn about read-mode temp writes only if Grok's docs establish that behavior.
- No QA-plan scenario is user-facing. No seed data, throwaway accounts, setup command, services, flags, or reset behavior are required for sign-off; test fixtures and fake binaries are committed, repeatable, and self-contained. S25–S27 are manual documentation checks.
- A sibling worktree, `feat-headless-merge-queue`, edits `src/runtimes/runtime.ts` (optional `queueWorktrees`/`runsDir` on `CommandSpec`), `src/runtimes/claude.ts`, `src/config/schema.ts`, and `src/routing/pick.ts`. Keep this task's edits to those files minimal and additive; inspect the sibling diff before integration and avoid changing Claude or routing unless a failing test proves it necessary.
- The controller reviews each implementation diff and obtains a separate reviewer pass. Before the PR, QA runs `npm run test:quiet` once on the cheapest cloud tier. Keep the plan Draft; do not approve or commit it in this stage.

## Waves

Wave 1 contains only Task 1, including its follow-up guard tests and the corrected S15 assertions; finish that amendment before wave 2. Wave 2 starts the additive runtime schema/plumbing change and independent documentation; its tasks own disjoint files. Wave 3 implements the guard, adapter, and repository config after Task 3 adds `grok` to `Runtime` and `RUNTIMES`. Task 7 integrates and verifies after every implementation and documentation task in wave 4; it should not use a real Grok session. All task tiers are `pool`.

### Task 1. Write all failing automated tests and fixtures

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/runtimes/grok.test.ts, test/runtimes/tool-guard.test.ts, test/cli/tool-guard.test.ts, test/fixtures/runtimes/grok/success.jsonl, test/fixtures/runtimes/grok/unknown-model.jsonl, test/fixtures/runtimes/grok/tool_calls.jsonl, test/config/schema.test.ts, test/config/repo-config.test.ts, test/cli/cli.test.ts, test/runner/run.test.ts, test/dispatch/launch-wait.test.ts, test/bugreport/diagnostics.test.ts, test/helpers/fake-bin.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19, S20, S21, S22, S23, S24, S28

Keep the already written, uncommitted tests and amend them before implementation. Prove the new cases fail for missing behavior with `npm run test:file -- <files>`. Adapt `out1.jsonl`, `out5.jsonl`, and `unknown-model.jsonl` from `.superpowers/grok-research/spike/`; strip absolute `/tmp` and `/home` paths and any live identifiers or secrets. Use `fakeBin(dir, "grok", ...)` for version and launch tests; extend the helper only if the existing API cannot express a scenario. Cover the 100 KB prompt-file boundary, YAML-significant prompt and docs-path strings, every compat switch in all access modes, and absent agent-file/MCP evidence. Extend the existing `test/dispatch/launch-wait.test.ts` for S21's report `inboxOf` coverage and launch-side S6–S8 cases; no new `report.test.ts` is needed. Assert the per-attempt `<runsDir>/<run-id>.<n>.agent.md` path for fresh, retry, and resume attempts (all distinct), file mode `0600`, `--agent` naming the written file, confinement of declared files to the runs dir, and a write failure stopping attempt construction before spawn. S20 is a confirming test of the current non-OpenCode lifecycle default, with no runner change expected.

For S15/S17, replace the false `Edit(docs/...)` assertions in `test/runtimes/grok.test.ts` with `--sandbox workspace`, a PreToolUse hook invoking `_tool-guard` with resolved docs roots, and `--disallowed-tools run_terminal_command`. Supply a fake `toolGuard` prefix in every docs command test except the explicit missing-guard case; test refusal when `toolGuard` is absent and when `docsPaths` contains a glob other than a trailing `/**`. Add `test/runtimes/tool-guard.test.ts` for the pure decision function: allowed docs writes, denied `..` traversal, sibling-prefix and symlink-escape paths, absolute and relative file paths resolved against payload `cwd`, missing `file_path`, denied shell, malformed payload fail-closed, and read/MCP allowed. Include `write`, `search_replace`, and any other mutating built-in named in the local Grok tool guide. Add `test/cli/tool-guard.test.ts` that spawns the `src/cli/bin.ts` fast path with hook JSON on stdin and checks an exit-0 JSON allow/deny response without loading the full CLI. S28's harness is the full-suite command; it is expected to fail at this stage and must become green in Task 7. Do not implement source behavior in this task.

### Task 2. Implement Grok adapter and per-attempt agent file

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 3
**Files:** src/runtimes/grok.ts, src/runtimes/tool-guard.ts, src/runtimes/index.ts, src/runtimes/runtime.ts, src/dispatch/launch.ts, src/cli/bin.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17

Implement `RuntimeAdapter` by mirroring Claude's JSONL parse/view and MCP allowlist and Codex's resumed-task preamble. `grok -p <brief>` switches to `--prompt-file <briefFile>` when launch sets `briefFile`; Grok never reads stdin, so the adapter's `stdin` is always undefined. Use `--output-format streaming-messages-json`, `-m`, `--permission-mode dontAsk`, `--agent`, and `-r` for resume. Quote hook argv with the existing `shellQuoteArgv`; use the existing `yaml` dependency to stringify frontmatter, never hand-build YAML. The frontmatter has sequence-form `mcpServers` with the Maestro worker server only when `spec.inbox` exists, no `env` key, and PostToolUse/Stop/SubagentStart hooks from the spec. Emit `MCPTool(maestro__inbox)` and the rest of the allowlist only when `spec.inbox` is set; Task 3 uses that recorded argv as inbox evidence. The body contains the role prompt, `ROLE_PREAMBLE`, `taskPreamble`, and applicable host-command note; on resume the task preamble also reaches the resumed brief.

Add only optional, additive fields to `CommandSpec`/`Command`, including `agentFile?: string`, `toolGuard?: string[]`, and `files?: { path: string; content: string }[]`. In `buildAttempt`, choose `<runsDir>/<run-id>.<attempt-n>.agent.md` after deriving the attempt log path, pass that absolute path into `command(spec)`, and write only declared files within the runs directory with mode `0600` before the attempt can be hosted. Set `toolGuard` like `inboxNudge` to `[node, BIN_FILE, "_tool-guard"]`. Each retry/resume gets its own numbered agent file. Keep the agent file outside the checkout and available throughout the attempt; avoid deleting it before report construction. The `--agent` path must match the created file. A file-write failure must fail attempt construction before spawn, not silently run without the injected server/hooks.

Map read to `read-only`, write/docs to `workspace`; deny read writes and docs shell commands. For docs, normalize each `docsPaths` entry: accept a literal path or a trailing `/**` by stripping that suffix, resolve it against `spec.checkout`, and reject any other glob or any missing `toolGuard` from `command(spec)` before launch. Do not use `Edit(docs/...)` allow/deny rules: the live check showed they do not confine headless edits. Add a PreToolUse command hook to the agent-file frontmatter using `shellQuoteArgv([...toolGuard, ...docsRoots.flatMap(r => ["--write", r])])`, and also pass `--disallowed-tools run_terminal_command`. Refuse unexpressible writable grants and unsupported host commands in `canProvide`; warn that docs confinement is tool-level rather than kernel-level, plus network grants and writable temp directories where verified. For read mode, add a temp-dir warning only if Grok's docs confirm it. Classify the verified unknown-model result, generic rate limits via `RATE_LIMITED`, and generic context-window errors; a missing result line stays an error.

Implement `_tool-guard` through the `src/cli/bin.ts` fast path, like `_inbox-pending`, with a tiny import graph and no `process.env` read in the new guard module. It accepts repeatable `--write <absolute dir>` roots and hook JSON on stdin, returning exit 0 and `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"..."}}` for denied calls, or the same shape with `permissionDecision: "allow"` for allowed calls. The pure decision function reads `tool_name`/`toolName`, `tool_input`/`toolInput`, and `cwd`. Deny `run_terminal_command`; allow `write`/`search_replace` only when their `file_path`, resolved against payload `cwd` and normalized for `..`, is within an allowed root using a path-segment boundary rather than a string prefix. Resolve existing paths or their nearest existing ancestors to prevent symlink escapes. Include mutating aliases named in the local Grok guide (`hashline_edit`, `Delete`, `StrReplace`, `EditNotebook`, and `write_file`) and deny mutation tools without a safe file path; deny `spawn_subagent`, `image_gen`/`image_edit`, and workflow execution because they can write indirectly, and disallow them at launch for docs if Grok exposes them. Allow reads and MCP calls. Invalid or unparseable input, invalid roots, and guard errors must emit a deny decision rather than running an unguarded tool.

### Task 3. Wire Grok into runtime plumbing, reporting, and detection

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/config/schema.ts, src/cli/main.ts, src/dispatch/report.ts, src/bugreport/diagnostics.ts
**Covers:** S18, S19, S20, S21, S22, S23

Add `grok` to the public runtime type and config allowlist first, preserving the internal `watch` distinction; Tasks 2 and 4 require this for `RuntimeAdapter.name: Runtime` and the zod `RuntimeEnum`. Accept either `agent_type` or `subagentType` for `_agent-event --detail-from-stdin` and include Grok in the event runtime allowlist. The existing non-OpenCode `lifecycleEvents` default already yields Claude-style names for Grok; keep S20 as a confirming test and change `src/runner/run.ts` only if it fails for a real mismatch. For Grok, `inboxOf` must check the recorded argv for `MCPTool(maestro__inbox)`, emitted by Task 2 only when `spec.inbox` exists. Bare `--agent` presence is insufficient, and report construction must not read the agent file. Extend diagnostics' runtime shape and `bins` test override with `grok --version`, retaining the current absent-binary convention. `configCheck` already uses the generic `probe.onPath(tier.runtime)`; verify that schema registration plus adapter warnings make its Grok tier reachable/unreachable and report warnings without a new probe path. Worker environment passthrough remains the existing explicit `env_passthrough` mechanism for `XAI_API_KEY` and `GROK_HOME`; document it in Task 5 rather than adding an implicit secret pass-through.

### Task 4. Add this repository's Grok tiers and billing

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 3
**Files:** .maestro/config.yml
**Covers:** S24

Add `grok-fast` (`grok-4.7-build-fast`) and `grok` (`grok-4.7`) with context `256000`. Use placeholder per-million prices from issue #64: Grok input/output/cache read/cache write `3/15/0.75/3`, and Grok-fast twice those values. Add both tiers to `dev` and `reviewer` `models:` lists and set `billing.grok: {mode: subscription}`. The prices are accounting placeholders, not verified CLI prices. Preserve existing pool ordering and unrelated role settings; config must load cleanly once Task 3 lands.

### Task 5. Document Grok Build setup and constraints

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** docs/setup.md
**Covers:** S25, S27

Add a Grok Build section with installation and login pointers from the local Grok guide, the two repo tiers and placeholder billing, a read/write/docs confinement table, compatibility-isolation switches, known limits, and `env_passthrough: [XAI_API_KEY, GROK_HOME]` as an opt-in example. Distinguish verified spike behavior from unverified error text. State that docs access uses a Maestro PreToolUse guard inside a workspace sandbox, is tool-level rather than kernel-level confinement, and temporary paths remain writable in workspace mode. No setup script or accounts are needed.

### Task 6. Update runtime mentions in plugin guidance and README

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** plugin/skills/configure/SKILL.md, plugin/skills/maestro-dispatch/SKILL.md, README.md
**Covers:** S26

Add `grok` to the configure skill's runtime choices with an example tier and update the dispatch skill and README runtime mentions, agent display descriptions, and confinement summary. Describe docs access as a workspace sandbox plus Maestro PreToolUse guard with a tool-level warning, consistent with `docs/setup.md` and the new live check. This is a dev task because the tech-writer role cannot write outside `docs/`.

### Task 7. Integrate and verify the complete change

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** 2, 3, 4, 5, 6
**Files:** none — verification only; any integration fix belongs in its owning implementation task
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19, S20, S21, S22, S23, S24, S28

Resolve only integration findings in the owning tasks' files; do not change this plan merely to make tests pass. Run focused tests for each affected area, then `npm run typecheck`, `npm run build`, and `npm run test:quiet` in CI order; read totals and failures from every command. Review `git diff` against issue #64 and the sibling worktree's additive interface changes. Verify S25–S27 manually against the docs, confirm no real Grok invocation appears in tests, and report unresolved facts (especially rate-limit/auth/context strings and read-mode temp writability). Ask the controller to dispatch the separate reviewer and cheapest-cloud QA pass required by the workflow before PR creation.
