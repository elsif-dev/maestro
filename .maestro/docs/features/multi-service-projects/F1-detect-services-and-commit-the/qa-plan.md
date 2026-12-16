# QA Plan: Detect services and commit the workspace repo
**Status:** Approved
**Feature:** F1 Detect services and commit the workspace repo (#486)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@f0bb62e

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | `detectServices` lists every git repo (`.git` dir or worktree `.git` file) directly under `services/` with its relative path and `configured` state, and skips `services/notes` (non-git) into `skipped`. | AC1 | automated | n | `test/multirepo/detect.test.ts` — lists api/web/shared/worker, skips notes |
| S2 | `inferEdges` produces the package-dependency edges (`web`→`shared`, `worker`→`shared`) and the openapi edge (`web`→`api`), each with a full-sentence `reason` naming the file and field. | AC1 | automated | n | `test/multirepo/detect.test.ts` — edge reasons for package and openapi signals |
| S3 | `order()` runs Kahn's algorithm over the fixture's edges, producing a valid topological order with ties broken alphabetically by path. | AC1 | automated | n | `test/multirepo/detect.test.ts` — deterministic alphabetical tie-break |
| S4 | Two services with a planted mutual dependency produce a non-empty `cycle`, both appended alphabetically at the end of the proposed order instead of `order()` throwing. | AC1 | automated | n | `test/multirepo/detect.test.ts` — cycle flagged, not rejected |
| S5 | `detect()` composes detection, edges, order and proposes a docs home of `<workspace>/docs` by default, returning the full `DetectResult`, all before anything is written to disk. | AC1 | automated | n | `test/multirepo/detect.test.ts` — full DetectResult shape, no writes |
| S6 | `validateDocsHome` passes the workspace's default `docs/` and any other git-checkout path, and rejects a non-git directory with a reason, without throwing. | AC2 | automated | n | `test/multirepo/commit.test.ts` — validateDocsHome accept/reject |
| S7 | `commit()` calls `validateDocsHome` internally and throws before any write when the plan's `docsHome` is not a git checkout, even when called directly (bypassing the skill's own pre-check). | AC2 | automated | n | `test/multirepo/commit.test.ts` — defense-in-depth docs-home validation |
| S8 | `clone()` given the fixture's local-path `cloneUrl` clones into `services/billing` and returns its path; a destination that already exists under `services/<name>` is rejected before git runs, naming the conflicting path. | AC3 | automated | n | `test/multirepo/clone.test.ts` — clone by local path; existing-destination rejection |
| S9 | Starting from a workspace whose `.gitignore` does not yet have a `services/` line (the fixture's own workspace `.gitignore` already contains one, so this scenario removes it first, or writes an empty `.gitignore`, before cloning), `clone()` adds `services/` to the workspace repo's `.gitignore` (via `ensureGitignored`) immediately after a successful clone, verified with `git check-ignore`; cloning again afterward does not duplicate the line. | AC3 | automated | n | `test/multirepo/clone.test.ts` — services/ gitignored after clone, no duplicate on re-run |
| S10 | `commit()` writes `.maestro/workspace.yml` with `services` (relative paths, confirmed order), `docs_home`, `stack_idle_timeout`, and `controller_cap` defaulted to 5, validated against `WorkspaceConfigSchema`, and commits it to the workspace repo's current (main) branch; `commitSha` is read back via `git rev-parse HEAD`. | AC4 | automated | n | `test/multirepo/commit.test.ts` — workspace.yml fields and commit sha |
| S11 | For every plan entry that is `configured` and included, `commit()` writes `.maestro/workspace.link` (one line, the workspace main checkout's absolute path) and appends its path to that service's own `.gitignore`; `git check-ignore` confirms it is ignored, and the service's own repo has no new commit. | AC4 | automated | n | `test/multirepo/link.test.ts` — link file written and gitignored, uncommitted |
| S12 | A plan entry with `include: false` (declined unconfigured service) gets no link file and is reported under `CommitResult.excluded` with reason `"declined"`. | AC5 | automated | n | `test/multirepo/commit.test.ts` — declined service excluded, no link file |
| S13 | Re-running `detect()` against a workspace with an existing `workspace.yml` reports `diff.added`, `diff.removed`, and `diff.unchanged` correctly, and carries over the prior confirmed order for unchanged services plus the prior `docsHome`/`stackIdleTimeout`/`controllerCap`. | AC6 | automated | n | `test/multirepo/detect.test.ts` — re-detect diff and carried-over fields |
| S14 | A service removed from `services/` and previously linked has its stale `.maestro/workspace.link` removed by `commit()` on the next confirmed plan that excludes it. | AC6 | automated | n | `test/multirepo/link.test.ts` — stale link removal on re-detect exclusion |
| S15 | A static-source test asserts `src/config/load.ts`, every store-path call site, and `src/tracker/select.ts` import nothing from `src/multirepo/`. | AC7 | automated | n | `test/multirepo/invariance.test.ts` — static import check |
| S16 | After `commit()` writes a link file for the fixture's `api` service, `loadConfig`, the store-path join, and `trackerFor` run against that service's checkout and produce the exact same result as before `commit()` ran. | AC7 | automated | n | `test/multirepo/invariance.test.ts` — behavioral before/after parity |
| S17 | `maestro workspace detect` prints the plain scriptable report (services, skipped, order, cycle, docsHome) and `--json` prints the exact `DetectResult` shape, including `diff` only when a prior `workspace.yml` exists. | AC1 | automated | n | `test/cli/workspace.test.ts` — plain and --json detect output |
| S18 | `workspace_detect`, `workspace_clone`, `workspace_validate_docs_home`, and `workspace_commit` are registered MCP tools and return the same shapes as their CLI/core counterparts. | AC1 | automated | n | `test/mcp/workspace.test.ts` — tool registration and parity |
| S19 | Running `commit()` twice against the same confirmed plan is safe: `workspace.yml` is rewritten idempotently (no-op commit-wise beyond an empty diff), `ensureGitignored` re-adds the same line only if missing, and link files are rewritten to the same content. | AC4 | automated | n | `test/multirepo/commit.test.ts` — idempotent re-run |
| S20 | First-time detect, confirm, and commit over the full fixture: the skill's detect summary, order/docs-home/configure-or-exclude/add-service questions, and the final commit success summary each show the fixture's real services, edges, and exclusions. | AC1 | manual | y | — |
| S21 | Declining to configure an unconfigured service (`shared` or `worker`) during the walkthrough excludes it with no link file, and the commit summary names it under "Excluded from this workspace" with reason and remedy. | AC5 | manual | y | — |
| S22 | Adding the fixture's `billing` service by local-path clone URL during the walkthrough makes it appear in the very next detect, looping back through the same questions. | AC3 | manual | y | — |
| S23 | Re-running the walkthrough after adding/removing a service under `services/` shows the diff (added/removed/unchanged) and preserves the prior confirmed order and docs home for unchanged entries. | AC6 | manual | y | — |
| S24 | Choosing a non-git docs-home path during the walkthrough is rejected inline with a reason and nothing is written; the same question is asked again until a git-backed path is chosen. | AC2 | manual | y | — |

## Risk areas

- Dependency-order inference (package/openapi signals) is explicitly unverified against real-world conventions per the PRD's own risk; S3/S4 only prove the chosen tie-break and cycle-append behavior is deterministic and testable, not that it generalizes.
- `commit()`'s multi-step write (workspace.yml commit, then per-service link files) has no atomicity across repos; S19's idempotent re-run is the only safety net if a partial failure happens between steps, so it must actually exercise resuming after a simulated partial failure, not just a clean double-run.
- Stale-link removal (S14) is an assumption beyond the PRD's literal acceptance criteria (per architecture.md); a regression here would only surface through F7's "missing link, falls back to local" path, which is out of scope for F1's own tests.
- Single-repo invariance (S15/S16) is the main regression guard against this feature accidentally coupling unrelated single-repo code paths to `src/multirepo/`; the static-import test must be kept in sync if new call sites are added to `loadConfig`/store/`trackerFor`.
- `.gitignore` editing (`ensureGitignored`) is new, uncommitted-by-design behavior in a service's own tracked file; a bug here could silently fail to ignore the link file, which only `git check-ignore` assertions (S11) would catch.
- `makeWorkspaceFixture`'s workspace `.gitignore` already contains a `services/` line, so S9 and any other "`services/` gets ignored" assertion must start from a workspace with that line removed (or an empty `.gitignore`) to actually exercise the append path, and must also assert no duplicate line appears on a second clone — testing against the fixture unmodified would trivially pass without exercising `ensureGitignored` at all.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S20 | n/a (terminal) | Run `/maestro:configure` against the seeded `acme-workspace` root; confirm the detect summary lists api/web (configured), shared/worker (unconfigured), skips notes, shows edge reasons and proposed order and docs home; step through confirm-order, confirm-docs-home, configure-or-exclude (configure both), and add-service (decline); confirm the final commit success summary names the workspace.yml path, commit sha, and each service's link file / `.gitignore` line. | none | `acme-workspace` fixture (seed script below) |
| S21 | n/a (terminal) | Repeat the walkthrough but pick "exclude" for `shared` at the configure-or-exclude step; confirm the commit summary's "Excluded from this workspace" section names `services/shared` with reason "declined" and the way back in, and that no `.maestro/workspace.link` exists under `services/shared` afterward. | none | `acme-workspace` fixture (seed script below) |
| S22 | n/a (terminal) | At the add-service step, provide the fixture's `cloneUrl` (a local filesystem path) for `billing`; confirm the clone succeeds into `services/billing`, detection re-runs automatically, and the add-service question is asked again. | none | `acme-workspace` fixture (seed script below) |
| S23 | n/a (terminal) | After a first commit, remove `services/worker` from disk and run `/maestro:configure` again; confirm the diff section lists `worker` under removed, lists any newly added service, and states the unchanged services (api, web, shared) kept their prior confirmed order and docs home. | none | `acme-workspace` fixture, re-run after removing `services/worker` |
| S24 | n/a (terminal) | At the docs-home question, enter a path that is not a git checkout (e.g. a plain temp directory); confirm the dialog explains the rejection, states nothing was written, and re-asks the same question; then supply the default `docs/` and confirm it passes. | none | `acme-workspace` fixture (seed script below); a scratch non-git directory for the rejected path |

### Seed data and fixtures

`makeWorkspaceFixture()` (`test/helpers/workspace-fixture.ts`) builds its workspace under `test/helpers/tmp.ts`'s `tempDir`, which is deleted on process exit — its own printed paths do not survive past the script that created them. The setup command below instead copies the fixture's whole temp root (the `acme-workspace` checkout plus the `remotes/billing.git` bare repo the fixture's `cloneUrl` points at, copied together so that path still resolves after the copy) to a fixed, persistent location outside any auto-cleaned temp directory, then prints the copied `workspace` and `cloneUrl` paths to use for `/maestro:configure` and the add-service step.

The copy plants `services/api` and `services/web` (configured), `services/shared` and `services/worker` (unconfigured), `services/notes` (non-git), the local-path-clonable `billing` source, and the `web`→`shared`/`web`→`api`/`worker`→`shared` dependency edges used by every sign-off scenario above. Each sign-off pass other than S23 should re-run the setup command first to get a workspace unmutated by a prior pass; S23 deliberately re-runs `/maestro:configure` against the same copy after a first commit and a `services/worker` removal, without re-running setup in between.

### Accounts

None — clone-by-URL is exercised with a local filesystem path, not a real remote host; no GitHub auth is needed.

### Flags and config

None.

### Services

None started; this is a git- and filesystem-only flow, no stacks or ports are touched.

### Stubs and reset

No stubs needed. Reset by re-running the setup command, which removes and rebuilds the persistent copy; `commit()` must be safe to run against a fresh copy of the same seed repeatedly (S19).

### Setup command

```
node -e '
import("./test/helpers/workspace-fixture.ts").then(({ makeWorkspaceFixture }) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const dest = path.resolve(".maestro/runs/signoff-486");
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const fixture = makeWorkspaceFixture();
  fs.cpSync(fixture.root, dest, { recursive: true });
  console.log(JSON.stringify({
    workspace: path.join(dest, "acme-workspace"),
    cloneUrl: path.join(dest, "remotes", "billing.git"),
  }, null, 2));
}).catch((e) => { console.error(e); process.exit(1); });
'
```

This is idempotent: it removes and rebuilds `.maestro/runs/signoff-486` on every run, so re-running it between sign-off passes always yields a clean copy of the fixture. Run it from the repository root; it prints the `workspace` path to point `/maestro:configure` at and the `cloneUrl` path to use for the add-service step.
