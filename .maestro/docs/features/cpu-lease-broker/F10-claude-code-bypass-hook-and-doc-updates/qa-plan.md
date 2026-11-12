# QA Plan: Claude Code bypass hook and doc updates
**Status:** Approved
**Feature:** F10 Claude Code bypass hook and doc updates (#195)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@1611527

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | The matcher recognizes an exact configured command despite repeated whitespace, an environment assignment prefix, or a preceding `cd x &&`; it rejects bare `npm test` here, extra args, redirection, quoted-as-one-word commands, `bash -c`, and already-wrapped `lease exec --` commands. A matching command ending in `&` (including an AND-list ending in `&`) is marked backgrounded; a command after a completed background list is not. | AC1 | automated | n | `test/lease/bypass-matcher.test.ts` — configured command segment matching, shell words, wrapper bypass, and background-list boundaries |
| S2 | With strategy `deny`, an uncovered worker or controller Bash match returns the approved PreToolUse deny JSON, names `lease_acquire`, `lease_poll`, and `lease_release`, emits no command rewrite, and does not run the command. | AC1 | automated | n | `test/lease/bypass-hook.test.ts` — deny JSON and F5 recovery instructions for worker and controller |
| S3 | A live explicit grant passes silently for a worker whose `MAESTRO_RUN_ID` and row match `run:<id>`, and for a controller whose live holder is an ancestor. Dead-holder grants and queued rows do not pass; reads do not reclaim, mutate the lease row, or create a missing leases.db. | AC1 | automated | n | `test/lease/bypass-hook.test.ts` — worker/controller held grants, dead and queued rows, and read-only snapshot |
| S4 | With strategy `grant`, an uncovered foreground match returns `updatedInput.command` invoking `lease exec --` around the original command and carries the tool-use id; a matching background command is denied with the approved foreground recovery text and is not rewritten. | AC1 | automated | n | `test/lease/bypass-hook.test.ts` — grant rewrite payload and backgrounded denial |
| S5 | `lease exec` performs immediate admission, uses injected spawn only after a grant, runs the original command, and releases on normal child exit and forwarded SIGINT/SIGTERM. A child killed by SIGKILL cannot release; a later admission reclaims its dead holder. | AC1 | automated | n | `test/lease/exec.test.ts` — immediate grant, spawn, normal/signal release; `test/lease/explicit.test.ts` — dead wrapper reclaim |
| S6 | Each immediate-admission refusal (at capacity/nonempty queue, unknown threshold, width above threshold, database unavailable) exits 75, spawns nothing, leaves no queued row for the wrapper owner, and prints the exact approved stderr sentence with the corresponding reason. | AC1 | automated | n | `test/lease/exec.test.ts` — four refusal reasons, exit status, exact stderr, no spawn and no queued row |
| S7 | A backgrounded match passed directly to `lease exec` exits 75 before sizing/admission/spawn, creates no lease row, and records one denied event; repeated event delivery with the same `tool_use_id` does not duplicate accounting. | AC1 | automated | n | `test/lease/exec.test.ts` — wrapper background refusal; `test/lease/bypass-events.test.ts` — tool-use deduplication |
| S8 | The existing F5 `admitExplicit` default remains queue mode: ordinary explicit acquire under pressure queues and preserves the established response/position behavior; only wrapper calls using immediate mode refuse without queue insertion. | F10 | automated | n | `test/lease/explicit.test.ts` — default queue-mode regression and immediate-mode distinction |
| S9 | Hook failures from a thrown snapshot, elapsed deadline, and invalid/bad config fail open silently: exit 0, no stdout/stderr decision, no bypass event, and completion remains bounded under 5 seconds. | AC1 | automated | n | `test/lease/bypass-hook.test.ts` — thrown snapshot, 500 ms deadline, invalid config, and silent bounded fail-open |
| S10 | `readBypassCoverage` returns Claude as observed with denied/granted/passed/refused counts including zeroes, while Codex, OpenCode, and Grok are unobserved with `counts: null`; recorded event counts respect the requested checkout/window. | AC2 | automated | n | `test/lease/bypass-events.test.ts` — event aggregation and runtime coverage distinction |
| S11 | The bypass-events migration is appended after existing migrations, preserves prior migration ids, creates the event table/indexes, and opening/upgrading a checkout database does not change the separate leases.db major/minor version (major 1, minor 2). | F10 | automated | n | `test/store/migrations.test.ts` — appended bypass migration and stable history; `test/lease/db.test.ts` — lease DB version unchanged |
| S12 | Claude worker settings and the controller plugin register a Bash PreToolUse hook with timeout 5; Codex, OpenCode, and Grok receive no bypass hook. Existing hooks remain intact. | AC1 | automated | n | `test/runtimes/claude.test.ts` — worker hook settings; `test/plugin/hooks.test.ts` — controller hook; `test/runtimes/hooks.test.ts` — other runtimes unchanged |
| S13 | `.maestro/roles/reviewer.md`, `plugin/skills/feature-start/stages/f7-verify.md`, and `docs/setup.md` explain the hook/F5 acquire-poll-release path, foreground/background rule, and honest unobserved runtime gap. | AC3 | automated | n | `test/docs/bypass-guidance.test.ts` — reviewer, F7 verify, and setup guidance |
| S14 | Reviewer can read actual agent-facing deny, grant rewrite, background denial, and wrapper refusal output by piping fake PreToolUse JSON to `_lease-hook` and invoking `lease exec` against a throwaway checkout. User judges wording against the approved UX mockups; no real Claude/model CLI is started. | F10 | manual | y | Follow S14 sign-off steps; compare emitted JSON, updated command, stderr, and exit status with `ux.md` and mockups |

## Risk areas

- **Matching boundaries:** Matching is exact shell words for a configured command segment, not substring or full-shell parsing. Operator precedence, assignments, list terminators, quoted words, redirection, wrappers, and already-wrapped commands can create bypasses or false matches. Keep tests aligned with the approved architecture parser limits.
- **Lease authorization and read-only behavior:** Worker ownership uses `run:<id>` plus checkout and run identity; controller passes only when a live matching holder is an ancestor. A dead holder, queued row, prefix row, or failed snapshot is not a grant. Hook reads must not reclaim, promote, or mutate leases.
- **Immediate admission and cleanup:** Wrapper refusal must never enqueue or spawn. Normal exit and forwarded signals release; SIGKILL skips cleanup and relies on process identity reclaim. Preserve F5's queue default.
- **Fail-open latency:** Hook snapshot/deadline/config failures must not block Claude or leak a decision/event. The 500 ms DB deadline sits within the 5 second hook timeout.
- **Accounting and coverage:** Dedupe by tool-use id without collapsing distinct outcomes/commands. Zero observed Claude counts must remain distinguishable from null unobserved counts for other runtimes.
- **Migration and runtime scope:** Append the store migration without changing history or lease DB version. Install the before-hook only for Claude worker/controller; Grok's unrelated docs guard is not bypass coverage.
- **Sign-off isolation:** Every command in sign-off that exercises the hook or wrapper uses dedicated temporary `HOME`, `CLAUDE_CONFIG_DIR`, and `MAESTRO_HOME`, plus a throwaway checkout/config. Never point these at the user's real Claude or Maestro directories.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S14 | none (CLI) | From the worktree root run `bash scripts/f10-signoff-setup.sh` (creates/reuses only its own temporary tree and seeds one granted explicit lease row). Use the printed exports or paths for temporary `HOME`, `CLAUDE_CONFIG_DIR`, and `MAESTRO_HOME` for every following command. Pipe a fake PreToolUse payload for `cd x && npm run test:quiet` to `node src/cli/bin.ts _lease-hook` with the throwaway checkout's default deny config; confirm JSON names all three F5 tools. Switch only the throwaway config to `workflow.lease_hook: grant`, pipe a foreground payload and confirm `updatedInput.command` contains `lease exec --` and the original command. Pipe `npm run test:quiet &`; confirm the background denial. Invoke `node src/cli/bin.ts lease exec -- npm run test:quiet` with capacity 1 and a harmless configured command/fixture; confirm refusal exit 75, the approved stderr sentence, and no queued row. Use the seeded live row to pipe the held command and confirm silent pass. Compare visible text to `mockups/deny.html`, `mockups/grant-admitted.html`, `mockups/grant-refused.html`, and `mockups/held-lease-pass.html`; do not start Claude Code or any model CLI. | none | Setup-created throwaway checkout/config, temporary home/config dirs, and one granted explicit lease row; harmless command fixture only |

### Seed data and fixtures

No external data. Automated cases create temporary checkout SQLite and lease databases, fake host snapshots, injected procStart/boot id/ancestor data, fake spawn and fake child signals. The planned `scripts/f10-signoff-setup.sh` creates an isolated directory under the OS temp directory and seeds one granted explicit lease row for the configured test command. It prints the paths/exports needed for manual commands and must support safe idempotent reruns and cleanup of only its own tree.

### Accounts

No accounts or external login. Login is `none`.

### Flags and config

Set the throwaway checkout config to `workflow.lease_hook: deny` for the deny step and `grant` for rewrite/background steps. Set `MAESTRO_LEASE_CAPACITY=1` only for the wrapper refusal step. All hook/wrapper commands must use the temporary `HOME`, `CLAUDE_CONFIG_DIR`, and `MAESTRO_HOME` exported by the setup script; never use the real `~/.claude` or `~/.maestro`.

### Services

None. CLI-only scenarios; URL is `none`, so no port is needed.

### Stubs and reset

Automated tests inject `HostProbe`, procStart, boot id, ancestor chain, fake spawn, and child events; they never invoke a model CLI. Manual steps pipe synthetic hook JSON and run only a harmless command in the throwaway checkout. Reset with `bash scripts/f10-signoff-setup.sh --reset`; verify it removes only its dedicated temp tree. If implementation names the script differently, update this plan and keep the isolation contract.

### Setup command

`bash scripts/f10-signoff-setup.sh` (idempotently creates temporary `HOME`, `CLAUDE_CONFIG_DIR`, `MAESTRO_HOME`, throwaway checkout config, and a granted explicit seed row; prints paths for the sign-off commands).
