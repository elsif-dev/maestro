# Issue Triage (Slice 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add P0–P3 issue priority, the `security` label, an `issues` grant that exposes the `issue_*` tools to workers, the `triager` built-in agent, and an epic-priority mode for `pm`.

**Architecture:** `src/tracker/priority.ts` is the single source of truth for priority, like `severity.ts`. The GitHub adapter treats priority as a first-class field, like severity, and enforces the kind and P0 rules. The issue MCP tools move into one shared registrar, used by the controller server and, behind a token scope, by the worker server. The agents are prompt and config files.

**Tech Stack:** TypeScript (erasable only), Node >=24.16 `node:test`, zod, `@modelcontextprotocol/server`, fake `gh` in `test/helpers/fake-gh.ts`.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-issue-management-design.md`, section "Slice 3: the triager".

## Global Constraints

- Erasable TypeScript only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- No new dependencies. Only `src/config/` and `src/runner/` read `process.env`.
- Tests never call real GitHub. Use the fake `gh`. Run them with `npm test`. Also run `npm run typecheck`.
- Label names: `priority:0` … `priority:3` and `security`. Display names: `P0 Security`, `P1 Urgent`, `P2 Normal`, `P3 Low`. Definitions are copied verbatim from the spec table.
- Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions` or `danger-full-access`.
- Work test first. The controller commits; workers do not commit.

## Review Focus

- A ticket that already carries `P0`-style or mixed-case labels (`Priority:1`): `parsePriority` is case-insensitive like `parseSeverity`, and a swap removes every `priority:*` label regardless of case. (Task 2 test: "update swaps a mixed-case priority label".)
- P0 set in the same call that adds `security` (`addLabels: ["security"], priority: 0`) must succeed; P0 with `removeLabels: ["security"]` must fail before any write. (Task 2 tests.)
- A worker without the grant calling an issue tool by name must get an error, not a silent no-op: the tools are not registered. (Task 4 test: "worker without issues scope lists no issue tools".)
- Changing `kind` away from bug or epic on a ticket that has a priority: `update` with `kind: "task"` on a prioritised bug fails `priority_kind` unless `priority: null` is passed too. (Task 2 test.)
- Claude workers must be able to call the issue tools: `--allowedTools` includes `mcp__maestro__issue_*` names only when the grant is on. (Task 4 test.)

---

### Task 1: Priority model

**Files:**
- Create: `src/tracker/priority.ts`
- Modify: `src/tracker/tracker.ts` (types and error codes)
- Test: `test/tracker/priority.test.ts`

**Interfaces:**
- Produces:
  - `type Priority = 0 | 1 | 2 | 3` in `tracker.ts`;
  - `Ticket.priority: Priority | null`;
  - `TicketDraft.priority?: Priority`;
  - `TicketPatch.priority?: Priority | null`;
  - `TrackerErrorCode` gains `"priority_kind" | "p0_not_security"`.
- Produces from `priority.ts`:
  - `PRIORITIES: readonly { level: Priority; name: string; definition: string }[]`, where `name` is `"P0 Security"` etc.;
  - `SECURITY_LABEL = "security"`;
  - `priorityLabel(p: Priority): string`;
  - `parsePriority(labels: string[]): Priority | null`;
  - `type Reach = "most" | "some"`;
  - `bugPriority(i: { security: boolean; devBlocking: boolean; severity: Severity; reach: Reach }): Priority`;
  - `PRIORITY_KINDS: readonly TicketKind[] = ["epic", "bug"]`.

- [ ] **Step 1: Write failing tests** in `test/tracker/priority.test.ts`:
  - `bugPriority` security overrides everything: `{security: true, devBlocking: true, severity: 3, reach: "some"}` → `0`.
  - devBlocking → `1` for every severity.
  - Matrix: sev0 most/some → 1/1; sev1 → 1/2; sev2 → 2/3; sev3 → 3/3.
  - `parsePriority(["bug", "Priority:2"])` → `2`; `parsePriority(["priority:9"])` → `null`.
  - `priorityLabel(1)` → `"priority:1"`.
  - `PRIORITIES.map(p => p.level)` → `[0, 1, 2, 3]`. Each definition equals the spec table text.
- [ ] **Step 2:** Run `npm test` and expect FAIL (module missing).
- [ ] **Step 3:** Implement `priority.ts` and the type changes. `toTicket` in `github.ts` must compile: set `priority: parsePriority(labels)` now.
- [ ] **Step 4:** Run `npm test && npm run typecheck` and expect PASS.

### Task 2: GitHub adapter priority and setup

**Files:**
- Modify: `src/tracker/github.ts` (`setup`, `create`, `update`, an `ensurePriority` helper beside `ensureSeverity`)
- Test: `test/tracker/github.test.ts`

**Interfaces:**
- Consumes: Task 1 exports.
- Produces: `IssueTracker.create` and `update` honour `priority`. `setup()` also creates `priority:0..3` (description `${name}: ${definition}`) and `security` (description `Security bug; always P0`) when missing.

Rules (all checked before any write):
- The resulting kind is not in `PRIORITY_KINDS` and the resulting priority is not null: `priority_kind` ("priority is for epics and bugs only"). The resulting kind is the patch kind or the current kind. The resulting priority is the patch priority or the current priority.
- The resulting priority is 0 and (the kind is not bug, or the resulting labels lack `security`, case-insensitive): `p0_not_security` ("P0 is reserved for security bugs; label it security"). The resulting labels are current + add − remove.
- Swap: remove every existing `/^priority:/i` label, then add `ensurePriority(p)`. `null` removes only.

- [ ] **Step 1: Write failing tests** (fake gh, same style as the existing severity tests):
  - create bug with priority 2 adds `priority:2`;
  - create task with priority → `priority_kind`;
  - create bug priority 0 without security → `p0_not_security`;
  - create bug priority 0 with `labels: ["security"]` succeeds;
  - update swaps a mixed-case priority label (`Priority:1` → `priority:3`);
  - update `priority: null` removes it;
  - update P0 bug with `removeLabels: ["security"]` → `p0_not_security`, and no PATCH or label calls are recorded;
  - update P1 bug with `kind: "task"` → `priority_kind`; with `priority: null` too it succeeds;
  - update with `addLabels: ["security"], priority: 0` succeeds;
  - setup creates the four priority labels and `security`, and skips ones that exist.
- [ ] **Step 2:** Run `npm test` and expect the new tests to FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test && npm run typecheck` and expect PASS.

### Task 3: Shared issue tools and CLI priority

**Files:**
- Create: `src/mcp/issue-tools.ts`
- Modify: `src/mcp/tools.ts` (replace the inline `issue_*` registrations with a call), `src/cli/main.ts`, `src/cli/args.ts`
- Test: `test/mcp/server.test.ts`, `test/cli/` (the existing issue CLI test file)

**Interfaces:**
- Produces:
  ```ts
  registerIssueTools(server: McpServer, issue: () => IssueTracker,
    guarded: (fn: () => unknown) => Promise<ToolResult>,
    o: { admin: boolean }): void
  ```
  - `admin: true` also registers `issue_detect` and `issue_setup`. The worker passes `false`.
  - It registers `issue_search`, `issue_get`, `issue_create`, `issue_update`, `issue_link`, `issue_unlink`, `issue_comment` and `issue_relations`.
- Changes to `issue_create` and `issue_update`:
  - `issue_create` takes `priority: 0..3` (optional). `issue_update` takes `priority: 0..3 | null`.
  - Both descriptions append: "Priority is for epics and bugs only. Bug rules: security → P0 (and label `security`); flaky test or blocks development → P1; else severity × reach." The `PRIORITIES` table is rendered like the severity scale.
- `issue_setup` description: "Create only missing type:<kind>, severity:0..3, priority:0..3 and security labels."
- CLI:
  - `maestro issue create … [--priority N]` and `maestro issue update … [--priority N|none]`;
  - a `issuePriority(value, allowNone)` parser mirroring `issueSeverity`, with the error `bad --priority X; use 0, 1, 2, 3[ or none]`;
  - help text in `args.ts` updated.

- [ ] **Step 1: Write failing tests:**
  - MCP: `issue_create` with `priority: 1` on a bug yields a ticket with `priority: 1`;
  - MCP: the `issue_update` schema accepts `priority: null`;
  - CLI: `issue create --priority 2` and `issue update --priority none` pass through;
  - CLI: `--priority 5` gives a usage error.
- [ ] **Step 2:** Run `npm test` and expect FAIL.
- [ ] **Step 3:** Implement. The existing MCP tool-list test must still list the same names.
- [ ] **Step 4:** Run `npm test && npm run typecheck` and expect PASS.

### Task 4: The `issues` grant on workers

**Files:**
- Modify:
  - `src/config/schema.ts` (`GrantsSchema.issues: z.boolean(BOOL_MSG).default(false)` and the `Grants` type);
  - `src/inbox/tokens.ts` (`mintToken(store, runId, now, extra: string[] = [])` appends the extra scopes);
  - `src/dispatch/launch.ts` (pass `["issues"]` when `role.grants.issues`);
  - `src/mcp/worker.ts` (register the issue tools when the token's scopes include `issues`; each call re-checks with `whoFor(d, "issues")`; the tracker is `requireTracker(d.cfg, { env: d.env })`);
  - `src/runtimes/claude.ts` (add `mcp__maestro__issue_{search,get,create,update,link,unlink,comment,relations}` to `--allowedTools` when `spec.grants.issues`).
  - Check `codex.ts` and `opencode.ts`. Codex already approves all maestro tools. OpenCode needs no change unless it allowlists tools.
- Test: `test/mcp/worker.test.ts`, `test/runtimes/claude*.test.ts`, `test/config/` schema test

**Interfaces:**
- Consumes: `registerIssueTools` from Task 3 with `{ admin: false }`.
- Produces: `Grants.issues: boolean`.

- [ ] **Step 1: Write failing tests:**
  - config: `grants: { issues: true }` parses, and the default is false;
  - worker lists the eight issue tools when the token has the `issues` scope;
  - worker without issues scope lists no issue tools;
  - with the scope, `issue_get` against the fake gh returns the ticket;
  - a token revoked after startup makes `issue_get` fail with the invalid-token message;
  - claude argv includes `mcp__maestro__issue_create` only with the grant;
  - `launch` mints the `issues` scope only for a granted role.
- [ ] **Step 2:** Run `npm test` and expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test && npm run typecheck` and expect PASS.

### Task 5: `triager` agent, `pm` epic priority, docs

**Files:**
- Create: `agents/triager.md`
- Modify: `agents/agents.yml`, `agents/pm.md`, `plugin/skills/configure/SKILL.md`, `plugin/skills/configure/agents-block.md`, `docs/setup.md`
- Test: `test/config/builtin.test.ts`, `test/config/builtin-files.test.ts`

**Interfaces:**
- `agents.yml` adds `triager` after `po`:
  ```yaml
  triager:
    description: Files, deduplicates, links and prioritises issues; audits issue trees.
    access: read
    grants: { issues: true }
    weight: light
    worktree: false
    prompt_file: triager.md
  ```
  `pm` gains `grants: { issues: true }`.

`triager.md` content (in the style of the other agents' prompts: short imperative lines). It covers:
- **Draft mode:**
  - two or more `issue_search` calls with state `all`;
  - on a duplicate, `issue_comment` and return it;
  - otherwise `issue_create` with the parent (an open epic or feature), blockers and, for bugs, severity with a one-line rationale;
  - decide security, flaky test or dev-blocking, and reach, then priority by the rules (state the matrix verbatim from the spec), adding `security` for security bugs;
  - never set priority on epics, features or tasks;
  - list epics without priority in `needsPriority`.
- **Audit mode** (`triage <ref>`): walk `issue_relations` and repair orphans, wrong-level parents, cycles and closed blockers. Fill or fix bug severity and priority, including P0 without `security`. Collect unprioritised epics.
- Report as JSON: `{action, ref, candidates, links, severity, priority, security, rationale, needsPriority}`.
- Ask through `ask` when the kind or parent is genuinely ambiguous. Never close issues.

`pm.md` gains an "Epic priority" paragraph:
- on the brief `prioritise epic #N`, read the epic, its children (`issue_relations`) and any linked PRD;
- choose P1–P3 (never P0) by user value and urgency;
- `issue_update` the priority and `issue_comment` a short rationale;
- report the choice.

Docs:
- the configure skill and agents block recommend dispatching `triager` to file tickets and then dispatching `pm` for each `needsPriority` ref;
- `docs/setup.md` documents the priority labels, the `security` label, `--priority` and the `issues` grant.

- [ ] **Step 1: Write failing tests:**
  - builtin `names` gains `"triager"` (after `po`);
  - `loadConfig(...).roles.triager.grants.issues === true`;
  - `roles.pm.grants.issues === true`;
  - builtin-files: `triager.md` exists and mentions `priority:0` and `security`.
- [ ] **Step 2:** Run `npm test` and expect FAIL.
- [ ] **Step 3:** Write the agent files and docs.
- [ ] **Step 4:** Run `npm test && npm run typecheck` and expect PASS.
