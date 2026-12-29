# Setting up Maestro

Maestro is a CLI (`maestro`) and an MCP server. Claude Code normally connects over HTTP to one on-demand daemon per user, shared by all projects. The daemon listens on `127.0.0.1:47990`; its record is `$XDG_STATE_HOME/maestro/mcp-daemon.json` (or `~/.local/state/maestro/mcp-daemon.json` when `XDG_STATE_HOME` is unset), and its log is beside it as `mcp-daemon.log`. It starts when Claude runs the plugin's `maestro _mcp-headers` helper to connect, or when Maestro launches a controller or Claude worker. The plugin's MCP entry uses `type: "http"`, the daemon URL, and `headersHelper: "maestro _mcp-headers --project ${CLAUDE_PROJECT_DIR}"`; the helper returns per-session bearer and checkout headers. Launched sessions receive `MAESTRO_MCP_URL`, `MAESTRO_MCP_CALLER` and `MAESTRO_MCP_CHECKOUT`; a plain Claude session gets a token minted by the helper.

The plugin's hooks also use HTTP: Bash lease admission posts to `/hooks/lease`, and inbox notifications post to `/hooks/inbox-pending`. They call the shared daemon directly, without spawning a Node process for each tool call. Unauthenticated hooks from plain sessions require a TCP peer owned by the daemon's user. On non-Linux systems, plain sessions receive no hook nudges because this peer check is unavailable; launched sessions with `MAESTRO_MCP_CALLER` continue to use authenticated hooks.

### Upgrading to the shared daemon

1. Rebuild Maestro with `npm run build` so the global `maestro` command has `_mcp-headers` and `_mcp-daemon`.
2. Run `maestro mcp --restart` to replace the daemon.
3. Reload the plugin, or restart Claude sessions, then use `/mcp reconnect all`.

Until step 1, the new plugin's helper command and hooks fail. The hooks fail non-blocking, and the MCP server shows failed until the rebuild. `maestro mcp --restart` reports the replacement daemon's URL and pid. If another process holds port 47990, check that process and read the daemon log at the path above. An unwritable state directory also prevents daemon startup; a user-scope stdio MCP entry is an escape hatch.

Dispatched workers on every runtime (Claude, Codex, Grok and OpenCode) reach the daemon over HTTP with their run token as the bearer, so no per-run `maestro mcp --worker` process starts. Set `MAESTRO_MCP_DAEMON=off` to keep workers on stdio. You can also add a separate MCP entry under another name to run the old per-session server, for example `{"command":"maestro","args":["mcp"]}`; its tool names use that entry's name (`mcp__<name>__*`), so they differ from the plugin's. `MAESTRO_MCP_URL` can override the daemon port for launched sessions; hooks continue to use port 47990.

How each runtime points its worker at the daemon (each was checked against the real CLI: Codex 0.171, Grok 1.0.92, OpenCode 2.4.1):

| Runtime | Worker MCP config | Token |
| --- | --- | --- |
| Claude | `--mcp-config` entry with `type: "http"` and `headers` | `Authorization: Bearer ${MAESTRO_RUN_TOKEN}`, expanded by Claude |
| Codex | `-c mcp_servers.maestro.url`, `http_headers` for the checkout | `bearer_token_env_var = "MAESTRO_RUN_TOKEN"` |
| Grok | agent-file `mcpServers` entry with `url` and `headers` | `bearer_token_env_var: MAESTRO_RUN_TOKEN`; Grok does not expand `${...}` in headers |
| OpenCode | `mcp.servers.maestro` with `type: "remote"` and `headers` | `Authorization: Bearer {env:MAESTRO_RUN_TOKEN}`, expanded by OpenCode |

Every entry also sends `X-Maestro-Checkout` with the run's checkout. Stdio remains the fallback for `MAESTRO_MCP_DAEMON=off`, and for OpenCode when the checkout path contains `{env:` or `{file:`, because OpenCode would substitute those patterns in the header.

## Install

```
npm ci
npm run build
npm link        # puts `maestro` on PATH
```

`npm run build` writes `dist/build-stamp.json` after compilation completes. The shared MCP daemon is replaced on `maestro mcp --restart` or its next connection after a rebuild. A newer stamped Maestro replaces the shared serve host on its next use and replays registrations; see [Shared serve host](#shared-serve-host).

Each project needs `.maestro/config.yml`. This repo's own config is the reference example. Create `.maestro/config.yml` by hand (copy this repo's `.maestro/config.yml` and adapt it), then validate it with `maestro config check`.

Maestro reads `.maestro/config.yml` and the prompt files it names from the checkout you run it in, so a branch's config changes take effect for dispatches from that branch's worktree before they merge. A worktree without its own `.maestro/config.yml` uses the main checkout's. The git-ignored `.maestro/config.local.yml`, the run store and run logs always come from the main checkout.

Worktree ports come from `ports: {range: [lo, hi], block: n}`, which defaults to `[20000, 29999]` in blocks of 10. When config.yml sets no `ports.range`, the `MAESTRO_PORTS_RANGE` environment variable (`lo-hi`, for example `10000-19999`) replaces that default. This repo's test setup uses it to keep test servers off the ports that live worktree servers use.

The `maestro:configure` skill can set the multiplexer, `issue_tracker`, `services` and `workflow` (see [Issue tracking](#issue-tracking) and [Feature workflow](#feature-workflow)).

`maestro:configure` also maintains a Maestro instructions block in the main checkout's `AGENTS.md` (or `CLAUDE.md`), stamped with the Maestro version and the rule ids it contains. A plugin SessionStart hook runs `maestro configure check --hook` on every session start in the main checkout; it is silent when the block is current, and otherwise prints one line suggesting `/maestro:configure` to update it or resolve conflicts with text outside the block.

### Issue tracking

With no `issue_tracker` key, Maestro uses GitHub and takes `owner/name` from the main checkout's `origin` remote; only github.com is supported. Set `repo: owner/name` to point at a different repo, or `issue_tracker: { kind: none }` to turn issue tracking off — the commands and tools below then report `issue tracking is off`. GitHub access goes through the `gh` CLI, which must be installed and logged in (`gh auth login`). Workers use `gh`'s stored login, or `GH_TOKEN` when included in the top-level `env_passthrough` setting in `.maestro/config.yml`.

```yaml
issue_tracker: { kind: github, repo: owner/name }   # repo optional; defaults to origin
# issue_tracker: { kind: none }
```

Each kind (`epic`, `feature`, `task`, `bug`) is detected as an enabled native org issue type with that name, else a `type:<kind>` label, else a bare `<kind>` label (such as GitHub's built-in `bug`), else `missing`. `maestro issue setup` creates only the missing `type:<kind>` labels, the `severity:0`…`severity:3` labels, the `priority:0`…`priority:3` labels, `security`, the `stage:*` labels the feature workflow uses, and `status:in-progress`; it never creates org issue types (that needs org admin). `status:in-progress` applies to any work item independently of the `stage:*` feature workflow labels.

```
maestro issue detect
maestro issue setup
maestro issue create --kind K --title T (--body FILE|- | --body-text T) [--severity N] [--priority N] [--label L]... [--parent R] [--blocked-by R]...
maestro issue get REF
maestro issue relations REF
maestro issue link REF (--parent R | --blocked-by R | --blocks R)
maestro issue unlink REF (--parent R | --blocked-by R | --blocks R)
maestro issue relink [--worktree PATH] REF
maestro issue comment REF (--body FILE|- | --body-text T)
maestro issue search TEXT [--kind K] [--state open|closed|all] [--limit N]
maestro issue update REF [--title T] [--body FILE|- | --body-text T] [--state S] [--kind K]
                     [--severity N|none] [--priority N|none] [--add-label L]... [--remove-label L]... [--assignee L]... [--no-assignees]
```

All eleven print JSON on stdout, and each has a matching MCP tool: `issue_detect`, `issue_setup`, `issue_create`, `issue_get`, `issue_relations`, `issue_link`, `issue_unlink`, `issue_relink`, `issue_comment`, `issue_search`, `issue_update`.

`issue relink` changes which issue a worktree is linked to (default: the current worktree). `pr_create` writes that issue into the PR's `Closes` line by default; pass `closes: false` to `pr_create` or `--no-closes` to `maestro pr create` when this PR is only part of the linked issue. `Refs #N` and `Part of #N` in the body also suppress the line. Use issue relinking after you split part of a feature into its own task. It only changes the link: the `status:in-progress` label and assignee stay on the old issue, so move them with `issue update` if you need to. `pr_merge`'s blocking-issues gate checks the issues the PR body closes with any GitHub closing keyword (`close`, `fix` or `resolve` and their forms, followed by `#N`, in any case), and falls back to the linked issue only when the body closes none.

### Reporting Maestro bugs

Maestro bug reports target `elsif-dev/maestro` regardless of this project's `issue_tracker` setting. Review a dry run and confirm the full body with the user before filing.

```
maestro bug-report context [--run ID]...
maestro bug-report search TEXT
maestro bug-report file --input FILE|- [--dry-run | --confirm-digest D]
maestro bug-report file --title T --summary S --happened H --repro R --expected E --actual A --severity N --severity-reason X [--run ID]... [--comment-on REF] [--dry-run | --confirm-digest D]
```

The matching MCP tools are `bug_report_context`, `bug_report_search`, and `bug_report_file`.

The dry run returns the filing target, full body and an action-bound digest. Show the target and body to the user and obtain approval before filing with that digest. A changed preview returns a new target, body and digest for another review. When reusing JSON input, remove `dry_run` or set it to `false` for the real call. Search returns `results`, or `unavailable` with an empty result list if GitHub cannot be reached.

`issue link` adds a parent or blocking link and `issue unlink` removes one; both take exactly one of the three flags. `--blocks R` on A ("A blocks B") is stored as a blocked-by link on B. `issue relations REF` prints the parent, children, blocked-by and blocking issues. `create --parent` and `create --blocked-by` set the links at creation time.

A parent must outrank its child: an epic holds features, tasks and bugs; a feature holds tasks and bugs; a task holds bugs; a bug holds nothing. A link that breaks this fails with `hierarchy`, naming both kinds; an unknown or missing kind skips the check. An issue that already has a parent must be unlinked before it can be re-parented. Self-links are `invalid`, blocking cycles are `cycle`, and GitHub's caps (100 children, 8 levels, 50 dependencies per relationship) surface as `limit` errors.

`issue update --assignee L` (repeatable) replaces the issue's assignees; use `@me` for the authenticated user, and `--no-assignees` to clear them.

Severity measures impact, not priority. When two levels fit, pick the more severe. Only bugs carry a severity.

| Level | Name | Definition |
| --- | --- | --- |
| `severity:0` | Critical | Outage, data loss or corruption, a security exposure, or a core flow broken for most users; no workaround. |
| `severity:1` | Major | A major feature broken or badly degraded; no reasonable workaround. |
| `severity:2` | Moderate | A non-core feature broken, or a core one broken with a workaround; limited reach. |
| `severity:3` | Minor | Cosmetic, typo, small annoyance or edge case; no loss of function. |

Only bugs and epics have priority. `priority:0` (P0 Security) is reserved for security bugs, which also carry the `security` label. `priority:1` is P1 Urgent, `priority:2` is P2 Normal, and `priority:3` is P3 Low. Use `--priority 0` through `--priority 3` when creating or updating, and `--priority none` to clear it on update. Dispatch `triager` to file and audit tickets; dispatch `pm` to prioritise each epic ref returned in `needsPriority`.

Roles with `grants: {issues: true}` can use the eight worker `issue_*` tools: search, get, create, update, link, unlink, comment and relations. The grant defaults to `false`; `triager` and `pm` have it enabled.

### Branch-only bugs

Branch-only bugs are never filed. Before filing a bug, check whether it reproduces on main or its faulty code exists on main (`git merge-base` or `origin/main`); if unsure, treat it as branch-only. File bugs on main without extra confirmation; public `/maestro:report-bug` reports keep their dry run, preview and confirmation. The worktree's lead tracks branch-only bugs in its task tree (`task_add`) or a gitignored notes file under `.maestro/runs/`, and resolves or explicitly carries over each one before `pr_create` or merge. Workers report bugs to their controller, which decides.

`configure_check` reports the `branch-bugs` rule as missing for AGENTS.md or CLAUDE.md blocks stamped before this rule existed.

### Shared serve host

Maestro serves docs, mockups and UX reviews from one on-demand host per machine and user, shared by every project. The hidden `_serve-host` process listens on `127.0.0.1:47991`, next to the MCP daemon's 47990; a conflict there fails host startup and never kills an unknown process. Its record, log, lock, token and registry live with the daemon state under `$XDG_STATE_HOME/maestro` (or `~/.local/state/maestro`): `serve-host.json`, `serve-host.log`, `serve-host.json.lock`, `serve-host.token` (mode `0600`) and `serve-host-registry.json`. Control calls use the token and accept only loopback requests.

Each registered worktree keeps its assigned `maestro` and `maestro-proxy` ports and URLs; `maestro ports` is unchanged. `start_work` and `create_worktree` register docs without a mux, `maestro serve --proxy <service|url> --slug <slug>` adds that worktree's proxy listener, and `remove_worktree` or `maestro serve --stop` unregisters only that worktree. A port conflict or a broken worktree affects only that registration; other worktrees keep serving. Whenever a worktree with a legacy serve record registers with the host, unregisters, or is removed, its legacy per-worktree `_serve` and `_proxy` processes and records are retired after ownership checks, and its old `serve` tab is closed on a best-effort basis if found; if the multiplexer is unavailable, the records are still retired and serving continues.

A newer stamped build replaces a healthy host and replays the persisted registrations; older stamped and unstamped (`node src/cli/bin.ts`) callers reuse it. `maestro serve --restart-host` restarts an ownership-confirmed host, replays registrations and reports any that fail to rebind. `serve_tab: false` is deprecated and no longer disables serving: it only disabled the former tab, and there is no serve tab now. `maestro serve --foreground [<root>]` is also deprecated; it registers, prints the URL and exits instead of staying in a pane. (Checked in `src/serve/host.ts`, `src/serve/host-lifecycle.ts` and `src/cli/main.ts`.)

### Multi-service workspaces

A multi-service workspace is a `<name>-workspace` git checkout (the directory name must end with `-workspace`) with a `services/` directory. Each service is a git repo directly under `services/`; `maestro workspace detect` skips non-git children. The workspace's `.maestro/workspace.yml` records the confirmed service order and the shared docs home. `services/` is git-ignored in the workspace repo (added automatically by `clone` and `commit`).

Run `/maestro:configure` against the workspace checkout. It detects services, proposes an order from package/OpenAPI dependency edges (cycles are reported, not guessed), asks you to confirm or edit the order, asks for a docs home, then for each unconfigured service asks whether to configure it now or exclude it. You can also add a service by cloning a URL or a local path into `services/`. On re-run, detect diffs against the existing `workspace.yml` and keeps the prior confirmed order and docs-home choice for unchanged services while reporting added, removed and unchanged entries.

The docs home must be inside a git checkout. The default is `docs/` in the workspace main checkout. `validate-docs-home` checks a path without writing anything.

`.maestro/workspace.yml` fields:

- `services`: service paths relative to the workspace main checkout, in the confirmed order. Entries may be path strings or `{ path, recipe }` objects; a path string means the service is included without a confirmed recipe. A recipe requires `start` (a non-blank command), `width`, and `rss_bytes`. `stop`, `health`, and `ports` are optional (`ports` defaults to an empty list). `rss_bytes` is stored in bytes; the detect report shows RSS in MiB.
- `docs_home`: the docs home path. It is stored relative to the workspace main checkout when it is inside that checkout (for example `docs/`), or absolute otherwise.
- `stack_idle_timeout`: optional positive integer, carried over on re-detect when already present.
- `controller_cap`: positive integer, default `5`, carried over on re-detect when already present.

Example:

```yaml
services:
  - services/api
  - services/shared
  - services/web
docs_home: docs/
controller_cap: 5
```

Recipes can be mixed with plain path entries:

```yaml
services:
  - path: services/api
    recipe:
      start: docker compose -f docker-compose.yml up -d
      stop: docker compose -f docker-compose.yml down
      health: "true"
      ports: [3000, 4100, 4200]
      width: 3
      rss_bytes: 1610612736
  - services/web
docs_home: docs/
controller_cap: 5
```

Detection proposes commands and ports from Compose, Makefile, Procfile, `package.json` scripts, and `.maestro/config.yml` `services:` ports. For commands, sources win in that order; ports are combined from every source. If both Compose filenames exist, `docker-compose.yml` is used. Width and RSS are estimates to review: RSS is estimated at 512 MiB per unit of width.

`/maestro:configure` reviews each included service that is configured on disk and lets you confirm, edit, or skip its recipe. Skipping an already-confirmed recipe removes it from `workspace.yml`. A proposal without `start` is marked incomplete and cannot be saved until a start command is entered. Detection and confirmation do not start anything or run the health command. `maestro workspace detect` prints proposals; `--json` includes their sources and notes.

On re-detect, a confirmed recipe carries over until you edit or skip it. If a hand-edited `workspace.yml` has an invalid recipe, that recipe alone is ignored. A stack without a health command cannot be reported as running. Recipes are not used to start stacks yet.

`maestro workspace commit --plan FILE` validates the workspace shape and docs home, writes `.maestro/workspace.yml`, and commits `workspace.yml` (and the workspace `.gitignore` when it changed) on the workspace repo's current branch. It also creates the workspace-wide state store at `<workspace>/.maestro/maestro.db` and commits a `.maestro/maestro.db*` ignore line in the workspace `.gitignore`. This store is separate from each service repo's own Maestro store. For each included service that is configured on disk (`.maestro/config.yml` exists), commit writes `.maestro/workspace.link` containing one line: the workspace main checkout's absolute path; linked services use that link to reach the workspace store. It also adds `.maestro/workspace.link` to that service's own `.gitignore` when missing, but it does not commit inside the service repo; the service owner commits that `.gitignore` change. Excluded or removed services do not get a link file, and a stale link is removed when a service is no longer confirmed.

A repo without a `.maestro/workspace.link` file is unaffected and does not use the workspace store.

CLI:

```sh
maestro workspace detect [--json]
maestro workspace clone <url> [--name NAME]
maestro workspace validate-docs-home <path> [--json]
maestro workspace commit --plan FILE [--json]
```

`detect` prints a plain report (or JSON). `clone` clones into `services/<name>` (the name defaults from the URL/path) and refuses an existing destination. `commit --plan FILE` reads a JSON `WorkspacePlan` with `services` entries `{ "path": "services/api", "include": true }`, `docsHome`, and optional `stackIdleTimeout`/`controllerCap`.

The matching MCP tools are `workspace_detect`, `workspace_clone`, `workspace_validate_docs_home`, and `workspace_commit`. Each accepts an optional `cwd` (the workspace checkout; defaults to the server's cwd). `workspace_validate_docs_home` takes `path`; `workspace_clone` takes `url` and optional `name`; `workspace_commit` takes `plan`.

### Start a feature in its own worktree

Start each task, feature or bug with `maestro start` (or the MCP `start_work` tool). It creates a named worktree and starts a Claude controller session there with the prompt; when the configured multiplexer cannot host it, the result includes a command to run manually. The worktree is registered with the shared serve host, so its `serve` field is `{ url, port }` even with no mux, and no `serve` tab is opened. `serve_tab` in `.maestro/config.yml` is deprecated and no longer controls registration; see [Shared serve host](#shared-serve-host). Maestro appends a short section telling the controller to coordinate with parallel worktrees and their sessions. Pass `--report-to NAME` (or MCP `report_to`) to name the main session that should receive its completion report. The controller dispatches its workers from its worktree.

Pass `--reopen` (or MCP `reopen: true`) to recover a worktree whose controller is not running. When the branch's named worktree already exists, Maestro opens a workspace for it on the multiplexer and starts a controller there with the prompt, or returns the manual command. It keeps the worktree's recorded links and issue, does not claim the issue again, and returns `reopened: true`. Without `--reopen`, an existing worktree is an error. Maestro cannot tell whether a controller is already running, so do not reopen while one is live.

```sh
maestro start feat/my-change --prompt "Implement my change and review it."
maestro start --issue '#42'
```

With `--issue REF` (or `issue` in `start_work`), Maestro derives the branch from the issue kind, number and title, and builds the controller prompt from its URL, title and body. You can still supply a branch or prompt to override those defaults. After creating the worktree, it assigns the issue to the current `gh` user, adds `status:in-progress` plus any `issue_labels` supplied in MCP, and comments with the branch name. If claiming fails, Maestro warns and continues starting work. `remove_worktree` removes only `status:in-progress`; extra labels such as `stage:design` stay. It also unassigns the current user when the branch has not been merged.

### Run a role in a worktree

Set `worktree: true` on a `docs` or `write` role to isolate its run. Override the role for one CLI dispatch with `--worktree` or `--no-worktree`; the MCP `dispatch` tool accepts the optional `worktree` boolean. This repo links `node_modules` into each worktree through the top-level `worktree_links` setting.

Maestro creates the worktree at `.maestro/worktrees/<run-id>` on branch `maestro/<run-id>`, based on the dispatcher's checkout HEAD. Uncommitted changes are not copied. When the run concludes, Maestro commits leftover changes, removes the worktree and keeps the branch. Review the report's `worktree.base` and `worktree.branch` with `git diff <base>..<branch>`, then merge the branch when ready.

### Set worker environment variables

Workers start with an allowlisted environment, plus any variables named in the top-level `env_passthrough` that the Maestro server's own environment has. To set a variable to a fixed value, give a tier or a role an `env` map:

```yaml
tiers:
  - name: free-cloud
    runtime: opencode
    models: [opencode/some-model]
    context: 128000
    env: {MIX_OS_CONCURRENCY_LOCK: 0}   # Mix's TCP lock fails with eperm in the OpenCode sandbox
roles:
  qa:
    env: {MIX_ENV: test}
```

Maestro applies the passthrough variables first, then the tier's `env`, then the role's `env`, so a role's value wins over its tier's. The variables also reach the attempt's `setup`, `prepare` and `--test` commands, and your shell's rc file cannot change them when the runner refreshes the env (see below). Numbers and booleans become strings. Names must match `[A-Za-z_][A-Za-z0-9_]*`. Maestro rejects a name that could weaken the sandbox or approvals: its own `MAESTRO_*` variables, the runtimes' `CLAUDE_*`, `ANTHROPIC_*`, `CODEX_*`, `OPENAI_*`, `OPENCODE_*`, `GROK_*` and `XAI_*` variables, `PATH`, `HOME`, `IS_SANDBOX`, and loader and shell hooks such as `LD_*`, `NODE_OPTIONS`, `BASH_ENV` and `ZDOTDIR`. (See `src/config/schema.ts`.)

Because `.maestro/config.yml` is committed, its `env` maps may not contain names that look like credentials (containing `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, `AUTH` and similar). Put those in `config.local.yml`, or list them in `env_passthrough`. In `config.local.yml`, a tier's or role's `env` adds to the one in `config.yml` key by key instead of replacing it.

### Prepare a role on the host

Some build tools need write access to sources that a `docs` role keeps read-only. For example, Mix touches stale sources while it compiles, so `mix compile` in the sandbox fails with `could not touch "lib/...": read-only file system` after a merge changes `lib/`. List the commands that need that access in the role's `prepare`. Only `docs` and `write` roles can use `prepare`:

```yaml
roles:
  qa:
    access: docs
    grants: {network: true, writable: [_build]}
    prepare: [mix compile, MIX_ENV=test mix compile]
```

Before each attempt, including reruns and resumes, Maestro runs these commands in order in the run's cwd, outside the runtime's sandbox and without the worker's run token. The worker then starts against the compiled build. Output goes to `<run>.<n>.prepare.log` beside the attempt's log. If a command fails, the worker does not start, the attempt exits with that command's code, and the report's `result` names the failing command. The prepare commands count against the run's timeout, and `stop` ends them. Prepare commands run with your permissions, so list only commands you trust.

Prepare commands and the worker resolve tools for the run's cwd, not for the directory the Maestro server started in. Just before it starts them, the runner starts your `$SHELL` as an interactive shell (`-i -c`, which reads its rc file such as `~/.bashrc`) in the run's cwd and takes the values it gives the worker's existing env vars, such as `PATH`. The resolved `PATH` comes first; any directory of the original `PATH` that the shell dropped follows it. A per-directory toolchain manager (mise, asdf, direnv) then picks the worktree's own versions (for example its `.tool-versions`), which are the versions the worker's own shell uses. Maestro's own variables and `HOME`, `USER`, `SHELL` and `TERM` never change, and no new variables are added. If `SHELL` is unset, or the shell fails, prints no env, or takes more than 5 seconds, the attempt keeps its env unchanged. (See `src/runner/login-env.ts`.)

Set `workflow.setup_command` to an idempotent dependency setup command, such as `mix deps.get` or `npm ci`. `maestro dispatch --setup` (or MCP `dispatch {setup: true}`) runs it on the host in the run's cwd before role `prepare`, including on reruns and resumes. When unset, dispatch returns a `warning` that dependencies were not refreshed. Setup is available only to `docs` or `write` roles. The merge queue requests setup for QA when merging main changes a dependency lockfile or manifest.
Use `maestro dispatch --test` (or MCP `dispatch {test: true}`) to run `workflow.test_command` on the host in the run's cwd before the worker starts, then give the worker the attempt's full output log as context. The worker still does everything the brief asks; the log only saves it from running the suite again. The exception is a run the merge queue dispatches with `test: true` (its QA): it only reports the test results. No run the merge queue dispatches can record sign-off verdicts, whether or not it has test output. This is intended for long test suites and is available only to `docs` or `write` roles. A fallback attempt (for example after a rate limit) reuses an earlier attempt's finished test log when the tree, `HEAD` and `workflow.test_command` are unchanged, rather than running the suite again; this assumes setup and `prepare` commands are deterministic.

### Host-side command leases

When a host-side heavy command needs to wait for capacity, the run has status `waiting_lease`. A detached CLI or MCP `dispatch` returns its `run_id`, `status: "waiting_lease"` and 1-based `lease_position`; immediately admitted dispatch responses are unchanged. `maestro status <run>` (or MCP `status`) reports `lease_wait_s` while waiting, plus `lease_position` and `lease_waiter` (`live` or `dead`) when available. If the lease state cannot be read, it reports `lease_error` instead of those queue fields. `maestro wait <run> --for <seconds>` leaves a queued run in `pending` when the interval expires. To cancel it, use `maestro stop <run>`; the run concludes as stopped and its queue entry is removed.

For a host-prefix run, a new command identity is first measured in a `baseline` cohort without a lease. While it has fewer than five complete baseline samples in the previous 14 days, dispatches alternate between `baseline` and `brokered`, starting with baseline. A baseline run never requests or waits for a lease. Once five samples are in the window, new runs are brokered; if samples age out and the count falls below five, alternating baseline fill resumes. Dispatch responses and run reports from `status` and `wait` include `cohort` and `cohort_identity`; the identity is the first underfilled command identity in prefix order, or `null` when no identity needs baseline fill. Runs without a host prefix have no cohort fields. This is implemented in `src/store/sqlite.ts` and `src/dispatch/launch.ts`.

Non-`done` terminal reports include `load_failure` with `attributable`, `reason`, `failureAt`, and (only for an above-threshold match) `matchingReading` containing `at`, `load1`, and `threshold`. Eligible failures are a started run timeout, a `never_started` run, or an unstarted worker after a `host failed:` error. Other terminal outcomes report `attributable: false` and `reason: "ineligible_outcome"`; successful `done` reports omit `load_failure`. Eligible readings must be timestamped from 60 seconds before `failureAt` through `failureAt`, inclusive. Attribution requires `load1` to be strictly greater than its saved threshold; equality is below threshold. Reasons are `above_threshold`, `below_threshold`, `no_eligible_reading`, `invalid_reading`, and `ineligible_outcome`. See `src/lease/load-verdict.ts`, `src/dispatch/load-finalize.ts` and `src/dispatch/report.ts`.

Unfiltered `maestro status` and MCP `status` (without ids or `active: true`) return an object containing the existing run rows and a machine-wide lease snapshot. An explicit empty id list is also unfiltered. A missing lease database is healthy and is not created by the read; `runs` may be empty:

```json
{
  "runs": [],
  "machine": {
    "holders": [],
    "queue": [],
    "load": {
      "load1": 0.42,
      "freeMemBytes": 17179869184,
      "cores": 16,
      "threshold": 14.4,
      "thresholdSource": "auto"
    }
  },
  "throughput": {
    "unit": "heavy commands completed per hour",
    "hourAlignment": "utc",
    "asOf": 1794443400000,
    "windowStart": 1793233800000,
    "windowMs": 1209600000,
    "minSamples": 5,
    "aggregate": {
      "baseline": null,
      "brokered": null,
      "comparison": "unknown"
    },
    "identities": [],
    "omitted": [],
    "session": null,
    "coverage": [
      { "runtime": "claude", "coverage": "observed", "counts": null },
      { "runtime": "codex", "coverage": "unobserved", "counts": null },
      { "runtime": "opencode", "coverage": "unobserved", "counts": null },
      { "runtime": "grok", "coverage": "unobserved", "counts": null }
    ]
  }
}
```

`throughput` is a sibling of `machine`, not a field inside it. It compares the `baseline` and `brokered` cohorts in heavy commands completed per hour for this checkout database. The example above is the empty report, not the full schema: a report with qualifying identities fills `identities`, and every successful report keeps the same key set. Hours are UTC. An identity qualifies with five complete samples in each cohort in the inclusive 14-day window ending at `asOf`. An identity below that floor is omitted from `identities` and excluded from both aggregates; `omitted` gives its reason and sample counts. Each arm's aggregate is the sum of the qualified completions divided by the sum of the busy hours across qualified identities. Median wall time and load-failure rate: lower is better. Completions per busy hour: higher is better.

With an open session, the session window is `[startedAt, asOf]`. `session` adds per-identity session completions, busy hours, and load-attributable failures, plus session totals and a session rate. Lease wait in milliseconds and bypass counts are session-wide and include all leased runs and bypass events in that window. Codex, OpenCode, and Grok stay `unobserved`, so their counts are unknown rather than zero. Without an open session, `session` and Claude's `counts` are `null`. Filtered status is unchanged. `maestro status <run>` and `maestro status --active` remain run arrays without a `throughput` key; their only addition is the optional feature `audit` described below.

Stored plan-gate audits are appended last when a returned run resolves to a feature with reportable gate records or recorded waits. Unfiltered status adds a top-level `audits` array after `throughput`, with one entry per feature, unique by `feature_key`, in first-seen run order; each entry has the same `feature_key` and `gates` shape as the `audit` on `feature stage` (see [Feature workflow](#feature-workflow)). Features are resolved from each run's cwd, so only canonical feature worktrees contribute. A run outside a feature, or a feature with neither reportable gate records nor waits, adds no entry; with none at all the `audits` key is absent and the output is unchanged. If the audit store cannot be read, only the audit is omitted; the base rows, `machine` and `throughput` stay as they are.

Filtered status gains only an optional `audit` on the first returned row for each feature with reportable gate records or recorded waits; later rows for that feature are unchanged.

### Throughput in session wrapup

The session summary written by `maestro session wrapup --phase summary --session ID` includes a `## Throughput` section between `Started:` and `## Costs`. It shows the same 14-day baseline/brokered comparison as unfiltered status, followed by session metrics for identities that meet the sample floor. The session window starts at that session marker; per-identity rows report completions, busy hours, and load-attributable failures for each cohort, including zero-activity identities. The session rate uses `heavy commands completed per hour`; lease wait is milliseconds and is counted once per run, and bypass counts cover the whole session. Coverage lists Claude as observed and Codex, OpenCode, and Grok as unobserved. If a throughput or bypass read fails, the section contains `Throughput unavailable: <message>` and the rest of the summary is still written. These rules are implemented in `src/lease/throughput.ts`, `src/session/wrapup.ts`, and `src/session/summary.ts`.

To inspect the approved F9 sign-off fixtures locally, run `node scripts/f9-signoff.ts setup`, then use `node scripts/f9-signoff.ts status qualified` for status JSON or `node scripts/f9-signoff.ts markdown qualified` for the wrapup section. Other markdown cases are `no-activity`, `no-session`, and `unavailable`; status cases include `omitted` and `empty`. The fixture uses `/tmp/maestro-f9-qa` and a throwaway `MAESTRO_HOME`; run `node scripts/f9-signoff.ts reset` when finished. The harness is defined in `scripts/f9-signoff.ts`.

`machine.holders` and `machine.queue` cover leases across every checkout sharing the same Maestro home. Live queued rows have contiguous 1-based `position` values and follow priority descending, enqueue time ascending, then an internal row-id tie-breaker. The internal row id is not returned. Dead database rows remain in their original group with `state: "released"`; released queue rows have no position. Status does not reclaim or delete them; admission or a waiter poll performs cleanup.

Lease rows retain fields such as `run_id`, `attempt_n`, `checkout`, `commands`, `width`, `rss_bytes`, `holder_pid`, `state`, `kind`, `priority`, `enqueued_at`, `granted_at`, and `position` when applicable. `rss_bytes` and `machine.load.freeMemBytes` are bytes; `enqueued_at` and `granted_at` are Unix epoch milliseconds; `load1` and `threshold` are numeric load values; `position` is 1-based. Queued rows have `granted_at: null`. An explicit controller lease may have `run_id: null` and `attempt_n: null`. `command_key` is included only when its stored value is non-null. `holder_pid` is recorded identity; `state` indicates whether the row is live. The private `owner_key`, `proof`, `holder_start`, `boot_id`, and internal row id are not exposed.

Probe readings that are unavailable remain `null`, never zero. `thresholdSource` is `override` for configured `MAESTRO_LEASE_CAPACITY`, `auto` for the `0.9 × cores` threshold, or `unavailable` when cores are unknown and no override is configured. An override is reported even if cores are unknown. These values describe the caller's loaded configuration and one probe sample; they are observational and do not promise a lease grant.

If an existing lease database cannot be opened, validated, or read, status still succeeds with the run rows and independently sampled `machine.load`, empty lease groups, and a `machine.error` string that includes the database path. Do not interpret empty groups alongside this error as proof that the machine has no leases. Inspect the named path, restore read access or a supported database, then run status again. Status does not change lease rows or the main `leases.db` content, and does not clean up rows. SQLite may create or touch `-wal` and `-shm` sidecars while reading an existing WAL database.

Filtered status preserves the existing array response and does not request a machine summary. For example, `maestro status <run>` and `maestro status --active` return:

```json
[
  { "run_id": "run-a14", "status": "running", "checkout": "/work/maestro" }
]
```

When the first row's run resolves to a feature with reportable gate records or recorded waits, that row gains `audit` using the same object as `feature stage`; sibling rows for the feature stay unchanged:

```json
[
  {
    "run_id": "run-a14", "status": "running", "checkout": "/work/maestro/feat/agent-gates-mockup-ux-f6-audit-on-feature-stage-and-status",
    "audit": {
      "feature_key": "agent-gates-mockup-ux/F6-audit-on-feature-stage-and-status",
      "gates": [
        { "stage": "hld", "path": ".maestro/docs/features/agent-gates-mockup-ux/F6-audit-on-feature-stage-and-status/architecture.md", "rounds": [ { "round_number": 1, "findings": [], "verdict": "approved" } ], "verdict": "approved" }
      ]
    }
  },
  { "run_id": "run-a15", "status": "running", "checkout": "/work/maestro/feat/agent-gates-mockup-ux-f6-audit-on-feature-stage-and-status" }
]
```

Scripts that consume unfiltered status as an array must migrate to `result.runs`; machine-wide data is available at `result.machine`. Scripts that filter by ids or `--active` can continue to consume the array.

Implemented in `src/dispatch/status.ts`, `src/feature/audit.ts`, `src/feature/gate-audit-events.ts`, `src/feature/surface.ts`, `src/lease/db.ts`, `src/cli/main.ts` and `src/mcp/tools.ts`.

Set the optional positive integer `lease_max_wait_s` at the top level of `.maestro/config.yml`, or override it in `.maestro/config.local.yml`, to conclude a queued run after that many seconds. When the limit is reached, the run concludes with status `error` and result `lease wait exceeded`.

Final reports include `lease_wait_s` separately from `duration_s`. The former is accumulated time waiting for a lease; the latter excludes that time. See `src/dispatch/launch.ts`, `src/dispatch/status.ts`, `src/dispatch/wait.ts`, `src/dispatch/stop.ts`, `src/dispatch/report.ts` and `src/config/schema.ts`.

Agents that run a heavy command directly use `lease_acquire`, `lease_poll`, `lease_cancel` and `lease_release`. Call `lease_acquire` with `{ "command": "<command>" }` before starting the command. If it returns `queued`, do not start it; poll with the returned `lease_id` about every 30 seconds or between other useful work, or cancel if the work is no longer needed. Run the command once only after a `granted` result, then release immediately when it ends, including on failure. Never hold one lease while waiting to acquire another. A lost acquire response can be recovered by repeating the same command; a lost cancel or release response can be retried with the same id.

Queued responses and polls include machine-wide `lease_position` and elapsed `lease_wait_s`. Polling may return terminal states `cancelled`, `released`, `expired` or `reclaimed`; do not run the command under that id. `lease_max_wait_s`, when configured above, also bounds an explicit queued request: it expires and returns an `expired` receipt on a later lease operation. While a hosted run has a live queued explicit lease, status shows `waiting_lease` with `lease_position`, `lease_wait_s` and `lease_waiter: "live"`; `wait` leaves its id pending without a countdown. The lease wait does not count against the run timeout: the runner and `wait` extend the deadline while the request is queued. This wait is accumulated in the final report's `lease_wait_s` and excluded from `duration_s`. After grant, release, cancel, expiry or reclaim, the next status shows the persisted run status without lease overlay fields; receipts remain on `lease_poll`. An `input_required` run keeps that status and its open questions alongside the lease fields. A controller lease row with no run does not change any run's status (`src/dispatch/status.ts`, `src/dispatch/wait.ts`, `src/runner/run.ts`, `src/lease/pause.ts`, `src/dispatch/report.ts`).

A controller's explicit leases belong to its Claude session in that checkout, not to one MCP server process. After `/mcp` reconnects the server, or `maestro session restart` resumes the session in a new Claude process, the controller can still poll and release leases it acquired before; the resumed process takes over as their holder. If a lease was reclaimed after the old process exited and before the new server took over, `lease_poll` and `lease_release` return its `reclaimed` receipt; release and cancel likewise return an `expired` receipt. Maestro reads the session ID from the parent Claude's `sessions/<pid>.json`, or `CLAUDE_CODE_SESSION_ID`; without one, ownership is tied to the Claude process. If the session ID changes inside one Claude process, for example after `/clear`, the next server keeps the leases that process holds in that checkout. The owner key is an HMAC under a per-user secret in `~/.maestro/controller-owner.secret` (under `MAESTRO_HOME` when set), so other sessions get the same `lease unavailable to this owner` error as for an unknown id. Closing the MCP server does not release its leases; they end when released or when the holding Claude process exits. The PreToolUse lease hook lets a controller run a command its granted lease covers when the hook request comes from the Claude process holding the lease. On Linux this holds whether or not the session was launched with `MAESTRO_MCP_CALLER`, and it survives `/mcp` reconnects; elsewhere the hook relies on the holder the headers helper recorded for the session's `MAESTRO_MCP_CALLER` token.

The tools are scoped to the owning worker token or controller Claude session. A controller row whose Claude process exits without a resume is reclaimed by a later lease operation; a different controller session cannot use its lease id. Terminal receipts support safe retry/poll for seven days. See `.maestro/docs/features/cpu-lease-broker/F5-explicit-acquire-release-mcp-tools-for/architecture.md` and `ux.md` for the response shapes and exact error actions. Host-side lease behavior is implemented in `src/lease/gate.ts`, `src/lease/wait.ts` and `src/config/schema.ts`.

#### Claude Code heavy-command hook

`workflow.lease_hook` is deny by default; set it to grant to use immediate wrapper admission. It accepts `deny` or `grant`. The worker installs a Claude `PreToolUse` hook for Bash through its `--settings` file. The controller plugin also installs a Bash hook using `maestro _lease-hook || true`; `|| true` lets Bash continue if a stale Maestro CLI does not yet support `_lease-hook`.

With `deny`, the hook applies this rule. Deny blocks an uncovered configured command and points to `lease_acquire`, `lease_poll`, and `lease_release`. With `grant`, a foreground call is rewritten to `lease exec`, which starts after immediate admission and releases its lease when the command exits. A refusal exits 75 without queueing. A command backgrounded with `&` is denied even under grant and is not wrapped. A held lease that already covers the command still lets it run. The wrapper could exit before the background command finishes.

The hook matches configured `test_command`, `setup_command`, and role `prepare` commands as exact shell words in one shell segment. For example, a configured `npm run test:quiet` matches with repeated whitespace, an environment assignment, after `cd x &&`, or with its own redirections such as `> out.log`, `2>&1` or `&> out.log` (the redirections are not part of the matched command); bare `npm test`, extra arguments, wrappers such as `time` or `bash -c`, and command substitutions do not match. Already wrapped `lease exec` commands are also ignored. If config loading or the lease snapshot fails or exceeds its 500 ms deadline, the hook exits 0, writes a diagnostic to stderr, and Claude uses its normal permission flow. The hook timeout is 5 seconds.

Claude coverage is observed, including zero counts; Codex, OpenCode, and Grok are unobserved. Grok's existing `PreToolUse` hook guards documentation writes and does not observe shell commands. Until those runtimes have before-hooks, their bypass counts are unknown, not zero. This is implemented in `src/lease/match.ts`, `src/lease/hook.ts`, `src/lease/coverage.ts`, `src/lease/exec.ts`, `src/runtimes/claude.ts`, and `plugin/hooks/hooks.json`.

Heavy host prefixes (setup, test and role `prepare`) for `qa` or `reviewer` runs dispatched by the merge-queue worker receive priority over routine lease waiters. Explicit leases those runs take with `lease_acquire`, or through `maestro lease exec` from the Bash hook, receive the same priority. The server reads the priority from the run's stored record, not from caller input; `lease exec` uses it only when the run's `MAESTRO_RUN_TOKEN` matches `MAESTRO_RUN_ID`. Resumed runs inherit their parent's priority. There is no public priority flag. Priority requests do not age, so sustained merge-queue traffic can starve routine waiters. This ordering is implemented in `src/mcp/worker.ts`, `src/dispatch/launch.ts`, `src/dispatch/resume.ts`, `src/lease/priority.ts` and `src/lease/db.ts`.

#### Shared lease database

Maestro processes that resolve to the same database path share one lease database, across every checkout and project on the machine. By default, that means every Maestro process run by one Unix user. There is no daemon: each process opens the SQLite file (WAL mode) when it needs a lease.

- **Location:** `$MAESTRO_HOME/.maestro/leases.db`, where `MAESTRO_HOME` defaults to `$HOME`. The file is created on first use, along with its parent directory. On a new machine with no overrides, it is `~/.maestro/leases.db`.
- **Permissions:** Maestro creates the directory with mode `0700` and `leases.db` with mode `0600`. On every open, it removes group and other bits from the directory and resets `leases.db`, `leases.db-wal` and `leases.db-shm` to `0600`.
- **Scope:** The database is per Unix user because its path comes from that user's `MAESTRO_HOME` or `HOME`. Processes owned by different users do not see each other's leases and do not wait on each other. Processes of the same user with different `MAESTRO_HOME` values also use separate databases. To make two shells or services running as the same user share admission, give them the same `MAESTRO_HOME`. A shared `MAESTRO_HOME` cannot join different users, because the `0700` directory and `0600` files block them.
- **Local filesystem only:** Maestro reads `/proc/mounts` on Linux and `mount` output on macOS. It refuses `nfs`, `nfs4`, `cifs`, `smb3`, `fuse.sshfs`, `fuse.rclone`, `smbfs`, `afpfs`, `webdav`, `osxfuse`, `macfuse`, `fusefs` and `ftp`. It also refuses when the filesystem type cannot be determined because the mount table is unreadable or no mount covers the path. On macOS, boot identity comes from `sysctl kern.boottime` and process start time from `ps`.
- **Format version, fail-closed:** SQLite `user_version` is the major format and currently stays at `1` so older Maestro builds remain compatible. Additive schema revisions are recorded in `lease_meta` (this release uses minor `3`); a missing metadata table means minor `1`. Older builds can continue reading and writing prefix rows in the additive schema. A major version above `1` is refused with `has format version N, newer than supported version 1; upgrade Maestro before retrying.` A file whose version is `0` but which already contains lease tables is treated as incomplete and is also refused. Unsupported files are not migrated or deleted. An older build may reclaim a dead explicit holder without leaving a receipt, making a later poll report unavailable, or promote an explicit queue entry after its wait deadline; these are accepted compatibility degradations.
- **Busy database:** Each lease operation retries for up to 5 seconds while another process holds the write lock, then fails with `remained busy beyond the 5s retry budget`.

#### Admission threshold

Maestro grants a lease only when `max(measured busy cores, Σ granted widths) + request width ≤ threshold`, and free memory covers the request's estimated memory. PSI CPU pressure at or above 50% vetoes grants. Otherwise, the broker uses measured CPU utilisation from `/proc/stat` when available, then falls back to the PSI estimate when pressure is at most 20%, and to the 1-minute `load1` average otherwise. The threshold defaults to `0.9 × cores`. Several grants made at almost the same moment can overshoot briefly because the new grants count at full width immediately while measured CPU use reflects the host's sampling window. If the core count cannot be read, requests queue rather than being granted. If free memory cannot be read, a request is granted only when no other lease is held.

To override the threshold, set `MAESTRO_LEASE_CAPACITY` to a positive integer, which replaces `0.9 × cores`:

```sh
export MAESTRO_LEASE_CAPACITY=12   # e.g. in ~/.profile, so every Maestro process sees it
```

The variable is read from the environment of each Maestro process (CLI, MCP server and workers), not from `.maestro/config.yml`. Set it where every Maestro process for that user inherits it, such as your shell profile, and restart running MCP servers so they pick it up. A value that is not a positive integer is a configuration error. See `src/config/home.ts`, `src/lease/db.ts` and `src/lease/admission.ts`.

#### Per-command sizing

Maestro keeps command measurements in the checkout's `.maestro/maestro.db`, keyed by checkout, command kind (`setup`, `prepare` or `test`) and normalized command text. They are separate from the per-user lease database. A command with fewer than three complete samples uses CPU ratio `1.0` (lease width `1`) and `1 GiB` RSS. With three or more samples, sizing uses the median of the latest ten. Since prefix commands run one after another, the prefix uses the largest per-command CPU ratio and RSS estimate; its CPU width is `max(1, ceil(ratio))`. Median wall time is retained for reporting and does not affect sizing. (Checked in `src/lease/size.ts` and `src/lease/gate.ts`.)

A reused test log adds no test sample. A command that exits nonzero still contributes when its measurement completed. Linux reads `/proc` and accounts for reaped children once. macOS uses `ps`, which has no reaped-child counter, so a child that starts and exits between polls can be missed. Both samplers poll about every 250 ms, which can also miss a short RSS spike. This is a known limit of macOS leasing. (Checked in `src/dispatch/launch.ts`, `src/runner/sample.ts`, `src/runner/sample-darwin.ts` and `src/runner/sample-import.ts`.)

For diagnostics, each attempt keeps its sampling metadata beside the attempt log: `<attempt>.prefix.json` lists the executed command prefix, and `<attempt>.sample.<index>.json` holds a complete measurement for that zero-based command index. These files are internal run artifacts; Maestro imports validated measurements into `command_samples` in the checkout's `.maestro/maestro.db`. The hidden `maestro _sample` command is an internal wrapper helper, not a command to run manually. (Checked in `src/dispatch/launch.ts`, `src/dispatch/prepare.ts`, `src/runner/sample-import.ts`, `src/cli/main.ts` and `src/store/migrations.ts`.)

## Pull requests

`maestro pr create` records the PR for the current worktree. After checks are green (or there are no checks), `maestro pr merge` evaluates every merge gate and merges that PR only if all gates pass. Use `--dry-run` to print the gate results without merging, or `--json` to print the result object:

```sh
maestro pr merge --dry-run
maestro pr merge --json
```

The result has `mergeable`, `merged`, `kind`, `pr`, `url`, `head`, `gates` and `issues` fields, plus `merge_sha` after a successful merge. `issues` lists the issues the gates checked: the PR's closing refs (`Closes #N`), or else the worktree's linked issue (as set by `issue_relink`). Each gate has `name`, `ok` and `detail`. Without `--json`, the CLI prints one line per gate and then `merged <sha>` or `not merged`. A PR must have been created from this worktree with `pr_create`; otherwise the command reports that no PR is recorded.

`pr_create` adds or refreshes a marked `## Agent-approved gates` section in the PR body when the worktree's feature has recorded gate audits, and removes it when there is confirmed to be no audit. The section is placed after the PR prose and before a final `Closes #N` line; that prose and closing-issue line are kept. When reusing an open PR, `pr_create` keeps its existing title and body and refreshes only the managed gates section. Pass `replace: true` to the MCP tool or `--replace` to the CLI to replace the title and body with the supplied values. A rerun skips GitHub's update when the body is unchanged.

| Gate | Passes when |
| --- | --- |
| `pr-open` | The PR is open, not a draft, and its head matches the worktree's local `HEAD`. |
| `mergeable` | GitHub reports `mergeable: true` and a mergeable state other than `dirty` or `blocked`. |
| `checks` | The checks verdict is `green` or `no_checks`. |
| `review-threads` | Every PR review thread is resolved. |
| `blocking-issues` | The linked issue has no open blocker. With no linked issue or tracker, this gate passes. |
| `docs-approved` | For feature work, all required feature docs are approved and unchanged since approval. |
| `qa` | For feature work, every automated scenario in `signoff.md` has QA verdict `Pass`. |
| `reviewer` | The latest concluded reviewer attempt in this worktree approved the exact Git tree at the PR head. |
| `signoff` | For user-facing or mixed PRs, readiness is `Verified` and every user-facing row in the feature or branch sign-off doc has user verdict `Works`. |
| `merge` | GitHub accepts the merge request for the gated PR head; this gate appears only when GitHub rejects or errors on the merge request. |

`docs-approved` and `qa` do not apply when there are no feature docs. The result still includes them with `ok: true` and `detail: "n/a: no feature docs"`. Errors evaluating a gate fail that gate. A refusal reports all gate details; fix the underlying work and run the merge command again. If it still refuses, leave the PR for a human to merge and watch with `pr_watch {until: "merged"}`. A green watch alone does not mean the PR is merged.

### PR classification and user sign-off

`kind` is `backend`, `user-facing` or `mixed`. With feature docs, the PR is user-facing if `architecture.md` says `User-visible: yes` or the QA plan has a user-facing scenario. It is mixed when such work also changes paths outside the feature folder and configured `docs_paths`. Otherwise it is backend. Without feature docs, matching a path in `pr.user_facing_paths` makes the PR user-facing; otherwise it is backend. A user-facing or mixed PR also needs the `signoff` gate. A bug or chore PR touching `pr.user_facing_paths` needs a committed branch sign-off doc, Verified readiness and user sign-off before merge.

Configure PR behavior under `pr` in `.maestro/config.yml`. `stuck_s` is the number of seconds a pending GitHub Actions check must run before `pr_rerun` cancels and reruns it; it defaults to 1800. `user_facing_paths` defaults to an empty list:

```yaml
pr:
  user_facing_paths:
    - plugin/skills/**
```

For feature work, open the sign-off sheet with `maestro feature signoff-open [REF]`; without a usable mux tab, the command returns a local sheet command. `maestro feature signoff-sheet [REF]` and the `/signoff/<feature>` page show each user-facing scenario's URL, login, data and steps. The corresponding MCP tool is `signoff_open` (optional `ref`). Run setup and verify reachability before opening; the user only needs to click and judge. Never paste credentials into chat, PRs or issues.

A bug or chore without feature docs uses committed `.maestro/signoff/<branch-slug>.md`, where `/` in the branch name becomes `-`. It has a title, `**Readiness:**` line, `| Id | Scenario | Mode | User-facing | QA | User | Note |` table and its own `## Sign-off readiness` section. Account credentials live only in gitignored `.maestro/signoff/<branch-slug>.local.json` (or `<prd>-<feature-id>.local.json` for a feature, e.g. `.maestro/signoff/demo-F13.local.json`), shaped `{ "accounts": { "<name>": { "username": "...", "password": "..." } } }`. Generate throwaway local/dev accounts per worktree; never commit credentials or real secrets.

The reviewer must finish with a verdict line:

```text
verdict: approve
```

Use `verdict: changes` when any finding must be fixed first. Approval applies only to the exact tree reviewed; a later edit or merge from main requires a new reviewer approval.

The controller finish flow is: watch checks until `green` or `no_checks`, then hand the PR to the merge queue (below), which runs `pr_merge`. If a bounce names a gate the controller cannot fix, it reports the gate details and waits for a human merge with `pr_watch {until: "merged"}`. Completion means merged, not merely green. The behavior described here is implemented in `src/pr/merge.ts`, `src/pr/gates.ts`, `src/feature/surface.ts`, `src/config/schema.ts` and `src/worktree/coordination.ts`.

### Merge queue

The merge queue takes green PRs through integration, testing, review and gated merge in FIFO order. After `pr_watch` reports `green` or `no_checks`, enqueue the worktree's PR with `merge_queue_enqueue {report_to: <session name>}` or `maestro queue enqueue --report-to <session>`. Enqueue starts one headless driver if none is running; it does not start an interactive controller session. A driver can drain multiple queued PRs. Claude session names change when a session restarts, so enqueue the same PR again with the new name to refresh `report_to`: the entry keeps its place and state. The queue run also checks `report_to` against the live sessions when it reports, and falls back to the worktree's session or the main checkout's session.

When the main checkout is open in herdr, the driver output appears in a `merge-queue` tab in that existing workspace. With no matching workspace, or when using cmux, it runs detached and returns a `log_path`. The `merge-queue` tab's pane is reused for later drains and keeps its transcript between drains. Read the transcript, but do not type into the pane or start programs there: the next drain runs its command in that pane's shell. With no mux configured, enqueue returns a manual command; run it from the main checkout:

```sh
maestro queue resume --foreground
```

The owner waits for the durable result with `merge_queue_wait {pr: <number>}` or `maestro queue wait --pr <number>`. Keep calling while the result is `pending`, unless it includes `driver`: that field reports a stalled, manual, or misconfigured driver and gives a `next_step`, `command`, or diagnostic to act on first. A `busy` driver is the exception: its process is alive but its heartbeat is stale, usually because it is waiting on a long QA or review run. Wait keeps polling and names the run; do not resume a busy driver, because that would start a competing one. A terminal result is `merged` with `merge_sha`, `bounced` with a `reason` and next step, `failed` with a `reason`, or `dequeued`. Fix a bounced PR, have the fix reviewed, then enqueue it again. `configuration_error` means the built-in `merge-queue` role is missing or lacks its queue grant; check the role configuration before resuming.

Inspect the lock, entries, and driver health with `merge_queue_status` or `maestro queue status [--json]`. The driver can be idle, launching, running, busy, dead, or stalled. Text status prints the driver first. Remove a PR with `merge_queue_dequeue` or `maestro queue dequeue [--pr N]`. After fixing a stalled drain's cause, restart it with `merge_queue_resume` or `maestro queue resume [--foreground] [--json]`; a newly enqueued entry also retries a stall. Resume requeues in-flight entries and starts a fresh driver. Wait reports a stall without repeatedly relaunching it. A stale heartbeat with unknown process liveness is recovered; a stale heartbeat from a proven live process is reported as busy, naming the live queue run it is waiting on, and is never resumed. The driver refreshes its heartbeat while it waits on its own bisect QA runs, so a long run alone does not make it look busy. If launch identity is still uncertain, wait reports `pending` with a diagnostic; retry resume after the launch can be confirmed dead.

When removing a batch member leaves restacking unfinished, the driver retries three times and then stalls with the cause and blocking PR in its reason; each attempt logs `[REMOVAL] batch <id>: finish pending (pending): <error>`. A `missing_expected_tree` refusal stalls immediately. Fix the cause or dequeue the blocking PR with `merge_queue_dequeue` or `maestro queue dequeue`, then resume with `merge_queue_resume`; you can dequeue another member of the batch while removal is pending. Queue stack merges ignore Git's `rerere.enabled` and `rerere.autoupdate` settings, so saved resolutions are not replayed: conflicts follow the queue's own rules or bounce the PR. (Implemented in `src/queue/driver.ts`, `src/queue/member-removal.ts` and `src/queue/stack-git.ts`.)

Every non-terminal status row also carries `position`, `batch_id` and integer `eta_s`. `position` is the one-based FIFO position (`-1` for a bounced row). `batch_id` is `batch-<rowid>` once the entry is claimed and `projected-<entry id>` before; a projected id may change until claim, and members of one claimed batch share that id and `eta_s`. Text status appends `position=<n>  eta_s=<seconds> (~<human>)`, where the parenthetical is a text-only human reading, not a JSON field:

```text
#2 queued                        batch_id=projected-8  position=1  eta_s=1080 (~18m)
```

`eta_s` is the rolling median of the last 20 classed batch claim-to-close durations in seconds, times the number of unfinished batches up to and including the entry's own, rounded once. With no classed history it is `merge_queue.eta_fallback_s` times that count. It is a coarse estimate that does not count down between polls: repeated status or pending wait calls return the same integer while the retained durations and unfinished-batch count are unchanged. A pending `merge_queue_wait` result carries the same `batch_id`, `position` and integer `eta_s` as status for that snapshot. Terminal status rows keep their existing shape and do not gain `position` or `eta_s`; terminal wait results omit all three.

For entries that belong to a recorded batch, status also includes `batch_id`; while a member is merging, `batch_progress` gives its one-based index inside that batch, total members and merged count — a different number from queue `position`. When available, `batch_activity` describes work such as restacking or QA. A merged row includes that PR's `merge_sha`.

In batch-mode bisect, a red stack is isolated by the driver instead of sitting on the retired `handed to F6 bisect` sentence. The live window is the smaller of `batch_size` and the batchable FIFO prefix: a one-entry queue and a `merge-queue:solo` head have a window of one, and a later solo entry stops the window. While a subset is open, `batch_activity` is `bisect PRs #<pr> … on <full base tree>` on every member row of the open batch and on the `pending` result of `merge_queue_wait`; text status prints `driver: running (bisect)` while the driver is running. The tree id is not truncated, and F6 adds no status key or wait terminal state:

```text
driver: running (bisect)
#481 testing: bisect PRs #481 #482 on 8a3f9c20d14b672e9f0c31a86bd47210c5e83f61  batch_id=batch-204
```

Terminal rows and wait results carry the isolation evidence in `reason`: a bounce uses `real_red: <n> failure(s): <names>` with `next_step` `fix, then merge_queue_enqueue again`; a red that does not isolate `failed`s the members with `red did not isolate; base=<base>; tested_tree=<tree>`; a PR red only on a later base but green alone on the original base `failed`s with `combination: real_red on <later base>; green on original base <original base>`. Infra failures use `timeout` for a vanished run or second inconclusive and `missing_qa_result` for a concluded qa run that recorded no result, with one retry for that qa; without usable failure names the PR `failed`s with `qa report missing` or `qa report missing for run <qa_run_id>` instead of bouncing.

If a post-merge tree differs from the batch's expected tree, status reports the persisted incident, including the landed PR and SHA, expected and actual trees, and next step. The text output marks `TREE MISMATCH` and `DRAIN STOPPED`; no further merge or automatic restack runs. Inspect the incident and reconcile `main` before deciding what to do next. The driver is reported as stopped while the incident remains unresolved. Stopping the drain (`queueStop`, called during session wrapup) marks every open batch aborted: status prints `driver: stopped (aborted)`, the bisect activity stays on its rows, unmarked members stay as they are, and the drain is not restarted for that batch. An unresolved tree mismatch still takes precedence, so that case prints `driver: stopped (tree mismatch)`. See `src/queue/ops.ts`, `src/queue/render.ts`, `src/queue/driver.ts`, `src/queue/resolve.ts` and `src/queue/window.ts`.

The built-in `merge-queue` role is enabled by default and uses Claude tiers only. Its Claude sandbox can write to validated owner worktrees and their Git metadata (worktree admin directory, objects and non-default branch refs). It cannot write to the main checkout, the default branch, `.git/config` or hooks. Each drain freezes that list of owner worktrees when it starts. If an owner removes its worktree with `remove_worktree` after its PR merges, later calls in the same drain skip that entry instead of failing. A worktree recreated at a frozen path is allowed again only if its Git metadata still matches the snapshot, and a dispatch target must still exist and be on the list. The headless merge-queue worker integrates `origin/main` into the owner's worktree, runs QA and the reviewer at the same time (a red result from either bounces the PR with that run's report and stops the other run), pushes once both are green, waits for PR checks, then calls `pr_merge` without bypassing its gates; the driver supervises this work. The worker records the QA class (`green`, `real_red` or `inconclusive`) through `merge_queue_update` with the QA totals. A solo `real_red` bounces with `real_red: <n> failure(s): <names>`; a solo `inconclusive` fails with the infrastructure reason and is not bounced. In a batch of two or more members, the worker dispatches one QA for the batch stack worktree and one reviewer per member, records the class once on the batch, and calls `pr_merge` on the stack worktree. The driver then merges members in FIFO order with a tree comparison, runs bisect, reviewer-removal retests and continuation. Stack conflicts are resolved automatically only for supported lockfile regeneration (which requires the relevant package manager to be available on the drain host) and same-spot pure append-only hunks in both branches, applied main first and then the branch. Other conflicts are non-trivial and bounce the affected PR. Before each batch member is merged, its PR checks are polled for up to 15 minutes per attempt; red checks bounce that member, while checks still pending at the bound produce a `checks_pending` handoff so the drain can continue later. Maestro tracks each member's cumulative checks-pending wait across those handoffs; once it reaches 60 minutes, that member is bounced on its own gate refusal instead, and the rest of the batch is restacked and retested. After an inconclusive or sandbox-only not-approve reviewer result, the queue allows one additional reviewer for that member; a second not-approve bounces that member. The procedure is in `plugin/skills/merge-queue/SKILL.md`. Queue operation supports GitHub PRs created from the worktree. The store is authoritative; GitHub labels mirror queue state. See `src/queue/stack-git.ts`, `src/queue/stack.ts`, `src/queue/batch-merge.ts`, `src/queue/driver.ts` and `src/queue/member-removal.ts`.

For every queue QA run (solo, batch stack and bisect), the qa worker records its class with the worker-only tool `qa_result`: call it exactly once with `{tests_run, failures, failure_names, error}`, the totals and failing test names. The tool is available to qa runs without the `queue` scope and is not listed on the public MCP server; an identical repeat call is a no-op and a different value is refused. Bisect evidence comes from that stored row. See `src/mcp/worker.ts`, `src/dispatch/launch.ts`, `src/queue/driver.ts` and `src/queue/resolve.ts`.

The merge-queue session itself never acquires a lease. Dispatching that role with setup, test or a configured `roles.merge-queue.prepare` is rejected; configuration validation reports `roles.merge-queue.prepare: the merge-queue session is never leased`. A dispatch rejected for a host prefix reports `merge-queue cannot run a host prefix; the merge-queue session is never leased`. Only dispatched QA and reviewer runs receive queue priority, for their host prefixes and their explicit leases. See `src/dispatch/launch.ts`, `src/config/schema.ts` and `src/queue/driver.ts`.

The project-only `merge_queue` block in `.maestro/config.yml` configures `batch_size` (default `4`, integer from `1` through `8`) and `eta_fallback_s` (default `1080` seconds, integer at least `1`). The fallback ETA is used when no classed batch duration has been recorded. Omit the block to use both defaults. Invalid values are configuration errors; `config.local.yml` does not accept this block. The live window is the smaller of `batch_size` and the batchable FIFO prefix. See `src/config/schema.ts`.

```yaml
merge_queue:
  batch_size: 4
  eta_fallback_s: 1080
```

### Feature toggles

Use `features` in `.maestro/config.yml` to control Maestro's merge queue and automatic PR merge. Both default to `true`; `config.local.yml` overrides each key independently:

```yaml
features:
  merge_queue: true
  auto_merge: false
```

Values resolve in this order: `default < auto-detected < config.yml < config.local.yml`. GitHub-native merge-queue detection can turn `merge_queue` off automatically; an explicit configuration value takes precedence.

| `merge_queue` | `auto_merge` | Behavior |
| --- | --- | --- |
| on | on | Enqueue and process PRs through Maestro's merge queue; `pr_merge` can merge when its other gates pass. |
| on | off | Enqueue as usual; the queue integrates, tests and reviews one PR at a time. A PR that passes every other gate waits in `awaiting_human_merge`, and `merge_queue_wait` / queue status report `ready for human merge` until a human merges it. A batch that was already open when `auto_merge` was turned off bounces its members with a re-enqueue reason. |
| off | on | Queue operations are disabled; merge directly with `pr_merge` / `maestro pr merge`, subject to all gates. |
| off | off | The controller stops at green, reports ready for human merge, and waits for a human to merge. |

The `user_requested` field on the `pr_merge` tool, or `maestro pr merge --user-requested`, lets a human explicitly request a merge while `auto_merge` is off. All other merge gates still run. Skills and agents never set `user_requested` or pass `--user-requested` themselves; only a human's own direct call does.

`maestro configure check` and the `configure_check` tool probe GitHub's repository rules endpoint and GraphQL `mergeQueue` field. The result is cached in `.maestro/merge-queue-detect.json`; probe errors preserve the previous result. The session-start hook refreshes detection at most every 15 minutes. `configure check` warns that both queues are active when `features.merge_queue: true` is set explicitly while GitHub's merge queue is detected; it also warns when a previously detected GitHub queue is no longer found. When GitHub's merge queue is detected and `auto_merge` is on, controllers hand the PR to GitHub's queue with `gh pr merge --auto`, then `pr_watch {until: "merged"}`. When `auto_merge` is off, they report "ready for human merge" and wait with `pr_watch {until: "merged"}`.

Inspect resolved values with `maestro features`, `maestro features --json`, the `features_list` tool, or `/maestro:features`. The text view shows the value, source and detection note when present; new registered toggles appear automatically:

```text
merge_queue: off (auto-detected) GitHub merge queue detected on main
auto_merge:  off (config.local.yml)
```

The registry currently defines `merge_queue` and `auto_merge` and leaves room for later toggles.

Add `merge-queue:solo` by hand or from a feature controller when a PR, such as one carrying a migration, should be tested alone. The queue reads this label and never adds or removes it: mirroring and reconcile manage only `merge-queue` and `merge-queue:on-deck`. A `merge-queue:solo` head has a window of one; a later solo entry stops the window before it. It is defined in `src/queue/window.ts`.

Queue CLI syntax is listed by `maestro --help`; commands are `enqueue`, `status`, `dequeue`, `resume`, and `wait`.

### Session kickoff and wrapup

The `/maestro:kickoff` and `/maestro:wrapup` skills reopen eligible worktree controllers at session start and coordinate their shutdown and a session summary at session end. `/maestro:restart` reconnects eligible live controllers after a rebuild; see [Restart live controllers after a rebuild](#restart-live-controllers-after-a-rebuild). Kickoff resumes only named, recorded worktrees whose controller is confirmed absent; live, unknown or ineligible worktrees are skipped. It uses the existing worktree start/reopen flow described above. If queued merge-queue work exists, kickoff resumes its driver; see [Merge queue](#merge-queue).

Wrapup has three phases. Run `maestro session wrapup --phase prepare` (or `session_wrapup` with `phase: "prepare"`) to get the session id, eligible worktrees, pane identities and active run ids. Preparation returns `prepareSeq`; pass that exact value to finalize as `--prepare SEQ` with the same `--session ID`. A newer prepare invalidates an older sequence. Before finalizing each live controller, the skill asks it to reply `SAFE: <one-line status>`. Record each prepared live worktree as `safe`, `idle` (idle notice without a reply), `timeout` (no reply before the wait expires), or `unreachable` (controller cannot be resolved). The optional status follows a colon, for example `--outcome <worktree>=safe:<status>`; repeat `--outcome` for each live worktree. Every prepared live worktree must have exactly one outcome. Prepared absent worktrees need no outcome and are finalized with the reason `no controller`.

Finalize handles live and absent worktrees one at a time: it stops and verifies their active runs, then verifies the controller pane is gone, then checks Git status, makes a WIP commit if needed, unregisters the worktree's serve listeners and closes its workspace. This run and controller stop sequence is the same for every outcome and for absent worktrees; the outcome sets only the recorded stop reason and summary status. A failed or unverifiable run/pane stop skips the remaining cleanup for that worktree and flags it in the result. Any WIP commit is local on that worktree's own branch; it refuses the main/base branch and detached HEAD, and never pushes. A worktree is removed only when its branch is merged and its checkout is clean; see the [worktree guidance](#start-a-feature-in-its-own-worktree) and [Merge queue](#merge-queue) for their respective lifecycle and merge procedures.

Before any cleanup, finalize captures each prepared worktree's F2 plan-gate audit in path order and stores it with the session. No run is stopped, pane closed, commit made or worktree removed until every prepared path has a terminal capture. A worktree resolves by its branch first, then by its prepared `issue` when branch resolution fails. An unresolved ref, a PRD or task ref, or a feature with no reportable F2 events contributes no audit. A store or projection failure stops capture before cleanup instead of recording partial evidence; retry the finalize call as described below. The finalize result fields are unchanged.

Use `maestro session wrapup --phase summary --session ID` after finalize. Kickoff, finalize and summary share one repository-wide lease; a concurrent call returns `{ busy: true }` and does no work. Finalize and summary are safe to rerun after an error or timeout: a step ledger tracks progress, and retries reconcile completed effects by the WIP commit trailer, digest's hidden marker or summary document path instead of repeating them. These commands are bounded: when a result has `done: false`, call the same operation again with its `next` value as `--cursor` until `done` is true. The skills follow this `{done, next}` cursor loop. Prepare is a single call that records the worktree snapshot. The tracker and PR client are optional, so kickoff/finalize and the summary still work without a GitHub remote; tracker-derived and PR-derived summary sections are omitted with a note when unavailable. Issue and bug searches cap at 50 each, and merged PR collection caps at 100 across two pages; a `truncated` flag in the summary identifies a cap that was reached.

Summary documents are written under `.maestro/docs/sessions/`. For touched open issues, the summary phase posts a wrapup digest comment carrying a hidden session marker; it skips closed issues and avoids duplicate comments. These comments require both the tracker and PR client to be configured.

The summary reads the stored captures, not live worktrees or F2 events, so a worktree removed during wrapup still contributes its audit. When at least one capture reports an audit, it adds a `## Plan-gate audits` section immediately after `## Worktrees` and before issue/PR activity. Each exact feature key appears once as a `### <feature_key>` heading, even when multiple prepared worktrees resolved to it; the first path in path order wins. Gates render in `hld`, `qa-plan`, `plan` order with their rounds, current verdict, findings, same-runtime mark and strongest objection. An escalated gate also shows the author and critic positions, open blocking findings and strongest objection; optional human verdict, reason and path follow the rounds. Untrusted text is escaped and line breaks are flattened so it stays literal. With no reportable audits the summary body is unchanged — no heading or extra blank lines — and the summary response (`done`, `next`, `docPath`, `note`) is unchanged. If a prepared path lacks a terminal capture, or stored captures cannot be read or validated, summary stops before writing rather than emitting a partial section.

```markdown
## Worktrees

- /repo/wt/F7 (feat/agent-gates-mockup-ux-f7): merged

## Plan-gate audits

### agent-gates-mockup-ux/F7-audit-in-session-wrapup

#### plan — escalated
- Round 1: blocked; same runtime: no.
  - Blocking finding (missing requirement): Retry behavior is unspecified.
  - Strongest objection: The plan cannot prove capture precedes removal.
- Escalation: author position: Capture when summary is written; critic position: Capture must finish before cleanup starts.
  - Open blocking finding: Retry behavior is unspecified.
  - Strongest objection: The plan cannot prove capture precedes removal.
```

### Restart live controllers after a rebuild

After rebuilding Maestro, a live controller's old MCP server refuses calls with `Maestro was rebuilt since this MCP server started`. Restart reconnects that controller to the current build and resumes its Claude conversation. Run restart from the main checkout so it can find the project's worktrees:

```sh
maestro session restart
maestro session restart --branch feat/my-change
```

The equivalent MCP tool is `session_restart`, with `{}` to select every worktree or `{ branches: ["feat/my-change"] }` to select named branches. The CLI accepts repeated `--branch` flags. Both interfaces accept a cursor (`--cursor C` in the CLI, `cursor` in MCP) to continue a page. If a result has `done: false`, pass its `next` value as the next cursor until it is done. A concurrent session operation can return `{ busy: true }`; retry after the other operation releases the repository lease.

Restart only proceeds when Herdr and Claude both report the controller idle. Herdr reports a ready controller as either `idle` or `done`; Maestro treats both states as idle. Claude's matching session file must still report `idle`. It finds the controller's Claude process in the pane: the pane process itself, or the `claude` process its shell runs in the foreground, as in panes opened by kickoff or restored after a reboot. It then reads that process's `~/.claude/sessions/<pid>.json`. It skips with the reason `busy`, `waiting on question`, `unknown activity`, `unknown controller`, `absent controller`, `branch not found`, `worktree not found` or `unsupported multiplexer <name>`, or with one of these identity reasons:

- `no pane process`: Herdr reports no process for the pane.
- `no session file`: the Claude process has no session file.
- `process changed`: the session file belongs to another process, or the process restarted after the first check.
- `session cwd mismatch`: the session runs in another directory.
- `session not interactive`: the session is not an interactive Claude session.
- `absent session id`: the session file has no session id.
- `session id mismatch`: Herdr's session id for the pane differs from the session file's, or the session changed after the first check.

Each page reports `restarted`, `skipped` and `failed` controllers separately. If a replacement fails after the old controller exits, the failure may include a `manual recovery` command; use that command from the worktree to resume the recorded conversation.

For each controller, Maestro gets the Claude process ID from its Herdr pane and checks the matching `sessions/<pid>.json` file under `~/.claude/` (or the directory set by `CLAUDE_CONFIG_DIR`). It verifies that the session belongs to that process and worktree before using its session ID. Herdr splits a replacement pane in the same tab, exits the old Claude process, then runs `claude --resume <id>` in the new pane with the worktree's port environment. The pane ID changes; the workspace and layout slot stay in place. The resumed controller reconnects to Maestro, and dispatched worker runs are preserved and keep running, so the controller can reattach to them with `wait`. This operation supports Herdr only; `cmux` and `none` report unsupported. See `src/session/restart.ts`, `src/session/claude-session.ts` and `src/mux/herdr.ts` for these checks and pane steps.

#### Verifying the queue

Set up a disposable fixture with `bash scripts/qa/merge-queue-signoff.sh --reset --profile herdr|headless|none`. It uses fake `gh` and `claude` commands, creates no real PRs, and calls no model. To check the Claude sandbox, run `bash scripts/qa/merge-queue-sandbox-smoke.sh`. This makes one real `claude -p` call with the shipped sandbox settings and reports `S38 PASS` or exits nonzero.

## Feature workflow

Two skills shipped in the plugin run a gated, idea-to-merge workflow: `/prd <idea>` for a new idea and `/feature-start <ref>` for one feature or task issue. The `start` skill routes to them; each hands off from the main checkout to its own worktree and controller session. In the worktree the controller runs `maestro feature stage` and follows the matching stage file under `plugin/skills/prd/stages/` or `plugin/skills/feature-start/stages/`. There is no coded stage engine: the skills hold the conversation and the gates, workers write the artifacts, and `maestro feature` owns the mechanics.

Two tracks:

- **PRD track** (`/prd`): discover, draft, review, approve, backlog, merge, on branch `prd/<slug>`. The approved PRD lands on main with its issues linked.
- **Feature track** (`/feature-start`): design, ux, hld, qa-plan, plan, build, verify, finish, on branch `feat/<prd>-f<n>-<slug>`. From the main checkout, `maestro feature start REF` resolves the ref, starts the controller, claims the feature's issue through `start_work` (assigns the current `gh` user, adds `status:in-progress` and `stage:design`, comments the branch) and registers the worktree with the shared serve host, returning its `{url, port}`. There is no `serve` tab; `maestro serve --foreground` is a deprecated compatibility command that registers, prints the URL and exits. Reopening reuses the worktree's assigned ports through the same host. `remove_worktree` unregisters the worktree and closes its workspace, including a legacy `serve` tab when its identity matches. A task issue (`T<n>`) takes the short path qa-plan → finish; user-facing tasks require readiness and user sign-off. If the feature's worktree already exists, `maestro feature start REF` returns `controller: "existing"`; use `maestro start <branch> --reopen` to start a controller there if none is running.

```
maestro feature start REF | resolve REF | stage [REF] | check DOC|REF | new TYPE [REF] | approve DOC | signoff [REF] [--set S<n>=<verdict>]... [--readiness Verified|Unverified] [--by qa|user] [--note T] | finish [REF]
maestro feature gate DOC [--author-run RUN_ID] [--json]
maestro feature gate-ask DOC [--json]
maestro feature gate-verdict DOC --verdict approve|changes-requested --reason TEXT [--json]
maestro serve [--stop | --restart-host] [--json]
maestro serve --proxy [<service|url>] --slug <slug> [--json]
maestro serve --foreground <worktree>            # deprecated: register, print URL, exit
```

`stage` is derived, never stored: the first required document that is missing or not Approved, then `build` while a plan task has no commit, then `verify` until readiness and signoff are complete, then `finish`. `check` reports findings as `path:line` and exits 1; `new` scaffolds `prd`, `notes`, `architecture`, `ux`, `qa-plan`, `plan` or `signoff` from `workflow/templates/` and refuses to overwrite. `approve` refuses on findings, sets `**Status:** Approved`, commits only that document, and mirrors the next `stage:*` label plus a comment onto the feature's issue (skipped when the tracker is `none`; a tracker failure is reported but keeps the commit). A document edited after approval is reported as changed since approval and its stage falls back until it is approved again — never skip a gate. `finish` merges `--no-ff` into the branch the main checkout has checked out, unregisters the worktree's serve listeners, removes the worktree, closes the issue with `stage:done` and comments the merge commit; for a PRD branch it requires an Approved PRD with an Issue in every Sub-features row.

`feature stage [REF]` (MCP `feature_stage`) returns that stage report and, when the feature has stored plan-gate audit records, appends `audit` as its last property. `audit` is a read-only projection of the stored gate events (`src/feature/audit.ts`, `src/feature/gate-audit-events.ts`); it does not grant approval, which still checks the current document revision. It has `feature_key` and `gates`, ordered `hld`, `qa-plan`, `plan`. Each gate has `stage`, a repository-relative `path` (`hld` uses `architecture.md`), `rounds` in event order and its current `verdict`, plus optional `escalation`, `human_verdict`, `human_reason` and `human_path`. A round has `round_number`, `findings` (`text`, `blocking`, optional `reason`), `verdict`, and optional `strongest_objection`, `same_runtime` or `failure_reason`. A failed round keeps `failure_reason` and omits critic-only evidence; a later human verdict becomes the gate's current `verdict` while earlier rounds stay visible. With no reportable gate records and no waits the response is unchanged and has no `audit` key.

The `audit` property, for example:

```json
{
  "audit": {
    "feature_key": "agent-gates-mockup-ux/F6-audit-on-feature-stage-and-status",
    "gates": [
      {
        "stage": "hld",
        "path": ".maestro/docs/features/agent-gates-mockup-ux/F6-audit-on-feature-stage-and-status/architecture.md",
        "rounds": [
          {
            "round_number": 1,
            "findings": [],
            "strongest_objection": "The rollout boundary could be underspecified.",
            "verdict": "approved",
            "same_runtime": false
          }
        ],
        "verdict": "approved"
      }
    ]
  }
}
```

Documents live beside the planning artifacts:

```
.maestro/docs/prd/<date>-<prd>.md            the PRD
.maestro/docs/prd/<date>-<prd>.notes.md      discovery notes
.maestro/docs/features/<prd>/F<n>-<slug>/
  architecture.md  ux.md  mockups/*.html  mockups/*.txt  mockups/*.ansi
  qa-plan.md  plan.md  signoff.md
.maestro/docs/features/<prd>/T<issue>-<slug>/   a task issue's folder
```

Every document starts with a `**Status:** Draft | Approved` line and a `**Feature:** F<n> … (#<issue>)` line (a task's documents use `**Task:** T<n> …` instead); a PRD has `**Status:**` only, and its issue refs live in the Sub-features table's Issue column. `architecture.md` also carries `**User-visible:** yes | no — <reason>`, which decides whether the UX stage and user sign-off run.

If any QA scenario is user-facing, `qa-plan.md` needs `## Sign-off readiness` with `| Scenario | URL | Steps | Login | Data |`. Use scenario ids `S<n>` or `shared`; Login is `none` or `account:<name>`, and Data names fixtures or `none`. URLs can use `${VAR}` from `.env.worktree`; assign service ports through the `ports` skill. Follow the table with `### Seed data and fixtures` (including loading), `### Accounts`, `### Flags and config`, `### Services`, `### Stubs and reset`, and `### Setup command` containing one idempotent command. Commit the setup scripts and fixtures. Seeding must refuse non-local databases (only localhost, 127.0.0.1 or Unix sockets). QA runs setup, opens every user-facing URL with its login and checks the described state before recording `maestro feature signoff <ref> --readiness Verified --by qa --note "<per-scenario reachability>"`; failures use `--readiness Unverified` and become fix tasks. `signoff_open`, user verdicts, `feature stage`, `/signoff` and the merge signoff gate refuse until readiness is Verified.

Run `maestro serve` in a worktree (never the main checkout); it registers that worktree's docs listener on the shared host at its assigned `maestro` port, bound to `127.0.0.1`. It serves rendered documents at `/docs`, mockups at `/mockups/<feature>/` with live reload, and the user sign-off page at `/signoff/<feature>`. `.txt` and `.ansi` files under `/mockups/<prd>/<feature>/<file>` and under `/ux/<slug>/...` (covering `mockups/`, `versions/v<n>/`, and `reference/`) render as HTML terminal panels, capped at the first 500 lines with a truncation notice when longer; `.html` mockups are unchanged. `/maestro:ux-review` gathers feedback only through the `maestro serve --proxy` annotator overlay, placed in front of either its mockups or the running app. In the overlay, **Panel** lists the whole review session: the current page group first, other page groups toggled by **Other pages**, open items before done ones, and a **Hide done** filter that does not change annotation state. Each entry has a done checkbox: `ux_address` checks it and shows the agent's reply, and ticking or unticking it by hand marks **Done by you** or reopens the entry. Numbered pins on the current page match the list numbers; when an element anchor no longer resolves, its hollow **moved?** pin stays at the saved coordinates and the entry reads **Anchor not found**. `feature start` and the `/prd` hand-off register the docs listener; `feature finish` and `maestro serve --stop` unregister it. `maestro serve --proxy` adds the worktree's annotator listener on its assigned `maestro-proxy` port.

For a UX review, `maestro ux check <slug>` validates `ux.md`, its named mockup files, and the review's settlement state. Human output lists findings as `path:line: message` (or `No findings.`), followed by `settled: <state>`. Use `--json` for exactly `{ "findings": [...], "settled": "<state>" }`; MCP `ux_check` returns the same fields. States are `draft` (not approved), `settled` (approved and matching its record), `changed` (renderable files differ), `unhashed` (approved without a record), and `invalid` (an invalid record or unsafe/unreadable mockup tree). The command exits 0 only when there are no findings and the state is `draft` or `settled`; it exits 1 for findings or any other state.

Open a review with `maestro open --ref <slug> --kind ux` (or MCP `open_page` with `{ ref: slug, kind: "ux" }`); this resolves to the worktree serve URL at `/ux/<slug>/`. Review that rendered page and give explicit approval in the controller pane before calling `maestro ux settle <slug>` or MCP `ux_settle`. Settlement marks `ux.md` Approved and commits it with `settled.json` and the complete renderable tree, including nested and unindexed files. The manifest records exact-byte hashes, so added, changed, or removed renderables are reported by path on the next check. HTML screens and `.txt`/`.ansi` command, success, and error frames appear together on the served UX review page.

For feature UX, `maestro feature ux-start [REF]` (MCP: `feature_ux_start {ref}`) reports which UX path a feature is on as `path: "prose" | "rendered"`, and on the rendered path records entry into the UX stage before the designer starts. A `prose` start returns the feature name, `stage: "ux"`, `path: "prose"` and `created: false`, with no `startedAt` and no `gate_start` event; repeats stay prose. A `rendered` start returns `path: "rendered"` with `created` (`false` when the start was already recorded) and an ISO `startedAt`, keeping the first timestamp on repeats. If the shared store is unavailable, the CLI writes `maestro: feature UX start unavailable: <reason>` to stderr and returns `{error: "store_unavailable", stage: "ux", started: false}`; stop before dispatching UX work. If `mockups/` is unsafe or unreadable (including a symlink or non-directory root, a nested symlink, or a permission error), UX start and `maestro feature approve <folder>/ux.md` fail closed without writing. Start writes `maestro: feature UX start blocked: <reason>` and approval writes `maestro: feature UX approval blocked: <reason>` to stderr; both return `{error: "ux_mockups_unavailable", stage: "ux", reason}` and exit non-zero. Stage derivation keeps the feature at UX. (CLI/MCP: `src/cli/main.ts`, `src/mcp/tools.ts`, `src/feature/surface.ts`, `src/feature/ux-gate.ts`, `src/feature/approve.ts`, `src/feature/stage.ts`, `src/ux/renderables.ts`.)

The controller opens the rendered `/mockups/<prd>/<feature>/` page with `open_page` and `kind: "ux"`, prints its URL, then asks for approval in the pane. The page lists every recursive `.html`, `.htm`, `.txt`, and `.ansi` file under `mockups/`; the page itself does not approve UX. `ux.md` remains the checked index: each named path must exist under `mockups/` and use one of those renderable extensions. On the rendered path, approval records the exact renderable digest and file set in `ux_approval`; adding, changing the bytes of, or removing a renderable file reopens UX for approval. A prose `ux.md` approval records no renderable digest or `ux_approval` event. (URL and listing: `src/serve/doc-url.ts`, `src/serve/server.ts`, `src/ux/renderables.ts`; index checks: `src/feature/check.ts`, `src/ux/check.ts`; approval: `src/feature/approve.ts`, `src/feature/ux-gate.ts`; drift: `src/feature/stage.ts`.)

Use `maestro open` or the `open_page` MCP tool to resolve a document or URL and open it. A document path or `--ref` target registers or reuses the worktree's docs listener on the shared host. For example, `maestro open docs/setup.md` opens a file under `docs_paths`, while `maestro open --ref F12 --kind plan` opens a feature plan. Raw HTTP(S) URLs are accepted too: `maestro open https://example.test/guide`. For a running app, use `maestro open --app-service web --app-slug signoff-12` or `maestro open --app-port 3000 --app-slug signoff-12`; both go through the live proxy annotator, never directly to the app port. The slug names the annotation stream that `ux_annotations` reads; it defaults to the service name.

`open_page` takes the corresponding `path`, `ref` plus `kind`, `url`, or `app_service`/`app_port` fields. It returns `{url, opened, via?, reason?}`. `url` is returned even when `opened` is false: `no display`, `opener failed`, and `auto-open disabled` are normal outcomes, not errors. When a connected Maestro tab acknowledges navigation, `via` is `tab`; otherwise Maestro tries the system browser (`$BROWSER`, `xdg-open`, or macOS `open`) and reports `via: browser` on success. Set `open: false` in `.maestro/config.yml` or `.maestro/config.local.yml` to disable automatic opening; it defaults to `true`.

Approval gates in the idea, PRD, UX-review and feature skills open the concept, proposal or review document before asking. Sign-off and live-app gates also read `ux_annotations` before asking.

Optional `workflow:` key in `.maestro/config.yml`:

```yaml
workflow:
  test_command: npm test                     # what qa verify runs; the default
  setup_command: npm ci                       # optional dependency setup before QA
  lease_hook: deny                            # deny uncovered Claude Bash calls; grant wraps with lease exec
  auto_approve: [hld, qa-plan, plan]          # example opt-in; the default is []
  signoff_url: http://127.0.0.1:${WEB_PORT}  # optional, linked from /signoff
```

`workflow.auto_approve` lists the plan gates a critic may approve. The only legal names are `hld`, `qa-plan`, and `plan`. Omit the key, or set `[]`, and no stage is opted in; that empty list is the default. The sample above opts in all three. Any other name, including `ux`, `signoff`, `merge`, `prd`, and `idea`, fails config load, and the error names that entry. A repeated legal name is stored once, in the order first written. `auto_approve` in `.maestro/config.local.yml` replaces the committed list and does not append. In feature-start, an opted-in stage runs the critic gate for up to three rounds; it asks the person if the gate escalates or is on the human path. An unlisted stage keeps its existing prompt. The controller instructions are in `plugin/skills/feature-start/stages/f3-hld.md`, `f4-qa-plan.md`, `f5-plan.md`, and `critic-gate.md`.

An opt-in does not take a gate already open with a person away from them; see [Critic-approved plan gates](#critic-approved-plan-gates).

`${NAME}` in `signoff_url` resolves from the worktree's `.env.worktree`; an unset name is an error. `maestro ports` regenerates the header and the `*_PORT` lines in that file (including `export` or indented ones) and keeps your other variables and comments, but not blank lines, so add non-port variables (for example `QA_HOST=127.0.0.1`) to `.env.worktree` directly. Do not give your own variables names ending in `_PORT`, because the next `maestro ports` run removes any `*_PORT` line it did not assign.

### Critic-approved plan gates

When `workflow.auto_approve` lists `hld`, `qa-plan`, or `plan`, those listed stage documents can be approved by the critic gate flow instead of the ordinary human approval path. Unlisted stages keep the existing check, stamp, and commit approval behavior.

For a listed stage, `feature gate` compares the opt-in moment (the commit that first listed the stage, or the first config load that listed it while uncommitted) with the earliest ready-form commit of its document (Draft, no `feature check` findings) or `gate_start` event. If the ready or start time is earlier, the gate was already open before opt-in: it stays with the person and no critic is dispatched or round used. Each stage is classified on its own, so the next listed gate with no pre-opt-in evidence takes the normal critic path. (CLI/MCP: `src/feature/opt-in.ts`, `src/feature/gate.ts`, `src/feature/surface.ts`, `src/cli/main.ts`.)

CLI: `maestro feature gate DOC [--author-run RUN_ID] [--json]` starts or advances the gate for the document's current revision. Supply the concluded author run in this checkout to start a critic attempt; after an attempt is reserved, later calls can omit it. `--json` prints the structured result. MCP: `feature_gate {path, author_run_id?}` returns that result.

CLI: `maestro feature gate-ask DOC [--json]` (MCP `feature_gate_ask {path}`) records `gate_start` for the current revision hash of this feature's `hld` (`architecture.md`), `qa-plan`, or `plan` document. It does not consult `workflow.auto_approve`, take a gate claim, or dispatch a critic, so it works for an unlisted stage too. The event uses the same `gate-start-<hash>` identity as `feature gate`: a repeat for that hash keeps the first timestamp and returns `recorded: false`. Plain text prints the five fields as labeled lines; `--json` prints `{feature_key, stage, path, revision_hash, recorded}`. A path that is not exactly this feature's document, including an absolute path or `..`, fails with `gate_evidence`. The feature-start prompts call `gate-ask` once immediately before each human approval ask: the `escalate`, `human_path` and `pre_opt_in_ask` branches of `critic-gate.md` (including the changes-requested re-ask), and the unlisted-stage fallback in `f3-hld.md`, `f4-qa-plan.md` and `f5-plan.md`. (CLI/MCP: `src/feature/gate.ts`, `src/feature/surface.ts`, `src/cli/args.ts`, `src/cli/main.ts`, `src/mcp/tools.ts`.)

Call flow:
- `pre_opt_in_ask`: the document was ready or gate-started before opt-in; show it to the person and ask for approval or changes. CLI prints `CRITIC: not started` with `READY AT` and `OPTED IN AT`; no critic id is returned. Record the decision with `feature gate-verdict` below, then run `feature approve` only for an approval matching the current revision hash. A change request sends the revised document back to the same person under a new hash.
- `wait`: wait for the returned critic run, then call `feature gate` again.
- `revise`: give the blocking findings to the author, revise the document, then call `feature gate` again. A failed round may return `revise` with no blocking findings (plus a failure reason). A document changed during review returns `resubmit` with the previous and current revision hashes; submit the current revision (subject to the round cap), and starting a new critic attempt for it needs the current revision’s author run id (`--author-run`).
- `approved`: the current revision has a complete matching approval, then call `maestro feature approve DOC`.
- `escalate`: present the author/critic positions, open blocking findings, and strongest objection to a person and record an explicit decision.
- `human_path`: present the current revision to a person; no further critic launch runs for that path until a matching human approval is recorded.

Record a person’s explicit decision with `maestro feature gate-verdict DOC --verdict approve|changes-requested --reason TEXT [--json]` (MCP `feature_gate_verdict {path, verdict, reason}`). `--verdict` accepts exactly `approve` or `changes-requested`; `--reason` is required, and must be nonempty for `changes-requested`. `--json` prints the structured result. A changes-requested verdict keeps the gate on the human path across revisions until a matching human approval for the current revision is recorded. Human verdicts are refused on a fresh critic-path gate and stale-hash evidence is refused. An already Approved document is not rewritten when the setting changes: `feature gate` reports `approved` with `already approved; no new verdict, audit rewrite, or approval commit`, and its existing approval commit is left as it is.

Gate rounds are stored durably: each round is one complete critic verdict on one revision, or a failed round when critic attempts fail. The engine does one retry after a failed attempt, so at most two critic attempts run per round; a round fails only when both fail. It escalates after at most three stored rounds. A critic approval records a strongest objection and marks whether critic and author used the same runtime. The authoritative gate record is the durable record in the checkout’s shared SQLite store; the stage document’s marked gate-audit block is a readable projection rebuilt from stored events. Approval checks stored evidence for the current revision hash before mutating the document. Those stored events are also projected read-only as the `audit` on `feature stage` and the `audits` on `status` (see [Host-side command leases](#host-side-command-leases)); the projection is informational and never grants approval.

When an `hld`, `qa-plan`, or `plan` document is approved, Maestro records the wait once the approval commit exists: one `gate_wait` event keyed by the approved `revision_hash`. Its data holds the `cohort` (`critic-approved`, `escalated`, or `human-path`), the ISO `ready_at` and its `ready_source` (`gate_start` or `ready_commit`), the `approval_commit` and ISO `approval_at`, and `wait_ms` (the approval commit's committer time minus `ready_at`). The cohort and ready instant come from events matched to that one hash; outside the pre-opt-in case the ready instant is that hash's own `gate_start`. Re-approving an unchanged document writes nothing; approving a later hash adds its own row. When no ready evidence matches, no row is written at all: a missing wait is omitted, never `null` or `0`. For an unlisted plan-gate document, `feature approve` tries to open the shared store to make this record; if that open fails, approval still succeeds and the wait is simply not recorded. Wait recording never changes the approval result. (Writer: `src/feature/gate-wait.ts`, `src/feature/approve.ts`, `src/feature/surface.ts`.)

The wait is read back as a top-level `waits[]` on `featureAudit()` — the same projection exposed as `audit` on `feature stage` and `audits` on `status`. It holds at most one entry per gate, the latest `gate_wait` for that gate, with `stage`, `path`, `revision_hash`, `cohort`, `ready_at`, `ready_source`, `approval_commit`, `approval_at`, and `wait_ms`. A gate absent from `gates[]` (an unlisted human path) can still have a `waits[]` entry. A wait alone makes `featureAudit()` return an audit with `gates: []`, so `feature stage` gains an `audit` and `status` gains an entry. Wrapup and PR sections still require at least one gate, so a wait-only audit adds no section there. When no gate has a wait row, the `waits` key is omitted entirely. This slice does not render `waits` into the stage document's Markdown audit block or into the F6, F7, or F8 views. (Projection: `src/feature/audit.ts`, `src/feature/gate-audit-events.ts`.)

Gate refusals use these error codes: `unlisted_stage` (document is not an opted-in gate), `invalid_audit` (gate-audit markers are malformed, duplicated, or unmatched), `missing_status` (document has zero or several **Status:** lines), `missing_author_run` (no concluded author run in this checkout), `verdict_not_eligible` (the gate has not entered the human path, or a change request has no reason), `stale_hash` (verdict evidence is for another revision), `gate_evidence` (no eligible matching approval evidence, or a `gate-ask` path that is not this feature's `hld`, `qa-plan`, or `plan` document), `pre_opt_in_classification` (git history, historical snapshot, config observation, or gate store unavailable while classifying), and `store_busy` (another controller holds the gate or an event conflicts). Classification needs full local git history and a readable gate store: a shallow clone or missing objects fails closed with `ERROR [pre_opt_in_classification]` before any critic or verdict proceeds. Restore history or store access, then retry `feature gate`. CLI errors print `ERROR [code]: message`; with `--json` the shape is `{ "error": { "code", "message", "path?", "current_revision_hash?", "verdict_revision_hash?" } }`. MCP gate errors use the same object and retain the error code.

The built-in `qa` agent (Quinn) writes `qa-plan.md` in plan mode. In verify mode it runs `workflow.test_command` and records verdicts with `maestro feature signoff --set S<n>=<Pass|Fail|Unverified> --by qa`. Its access is `docs`, so on Codex its writes are confined to doc paths — a test command that writes caches or coverage outside them can fail. Patch the role with `roles: {qa: {access: write}}` or narrow `test_command`; the `maestro:configure` skill says the same.

The backlog stage (P5) needs issue tracking (`issue_tracker` must not be `none`). `triager` is built in: it files, dedupes, links and audits issues (`triage <ref>`), but in P5 it does not draft the batch — the controller checks duplicates with `maestro issue search TEXT` and writes a proposal to `<main>/.maestro/runs/issues/<prd>-<n>.proposal.md`, you approve that exact batch under a sha256 gate, then the controller files it with the [Issue tracking](#issue-tracking) commands (`issue create` with `--parent`/`--blocked-by`, `issue link` for the rest) and a docs-capable role writes the refs into the PRD's Issue column; `triager` then audits each new epic. Only then does `stage` say `merge`.

## Built-in agents

Maestro provides eleven agents. If `agents` is omitted, all eleven are enabled; set it to a list to select a subset. `roles` entries matching enabled built-ins patch those agents. Other `roles` entries remain custom roles.

The personas are adaptations from the BMad Method, MIT, Copyright (c) 2025 BMad Code, LLC ([upstream project](https://github.com/bmad-code-org/BMAD-METHOD)); see [`agents/NOTICE`](../agents/NOTICE).

| Name | Persona | Access | Weight | Produces |
| --- | --- | --- | --- | --- |
| `explorer` | Maestro's own | read | light | Answers citing `path:line` |
| `analyst` | Mary | docs | standard | `brief`, `research`, `prfaq` docs |
| `pm` | John | docs | heavy | `prd` docs |
| `ux-designer` | Sally | docs | standard | `ux` docs |
| `architect` | Winston | docs | heavy | `architecture` docs |
| `po` | Sofia | docs | standard | Reviews PRD slicing and proposes supporting tasks |
| `qa` | Quinn, the test architect | docs | standard | QA plans, verification reports and sign-off verdicts |
| `triager` | Maestro's own | read | light | Filed and audited issues; epic refs needing priority |
| `dev` | Amelia | write | heavy | Code, test first; never commits |
| `reviewer` | Amelia's code review, split out | read | heavy | Findings with `path:line`, severity, and a verdict |
| `tech-writer` | Paige | docs | light | Project docs under `docs_paths` |

Planning artifacts use `.maestro/docs/<type>/<yyyy>-<mm>-<dd>-<name>.md`, where `<type>` is `brief`, `research`, `prfaq`, `prd`, `ux`, `architecture`, `epic`, or `story`. `.maestro/docs/**` is always appended to the effective `docs_paths`, so planning agents can write these artifacts without project config.

All built-ins use the controller's worktree by default. Map weights to pools of tier names in `weights`; each of `light`, `standard`, and `heavy` takes one tier name or a non-empty list without duplicates, and a single name means a pool of one. The keys you leave out stay unset, so a role whose weight has no pool and no `default_tier` needs `--tier`.

With no `weights` key at all, Maestro derives all three pools from the tier ladder (cheapest first): it drops the most expensive tier when the ladder has three or more tiers, then takes windows of `ceil(n / 3)` tiers — `light` from the cheap end, `heavy` from the expensive end, `standard` the middle with one neighbour on each side. For this repo's ladder (free-local, free-cloud, luna, sonnet, sol, opus) that gives `light: [free-local, free-cloud]`, `standard: [free-cloud, luna, sonnet]`, `heavy: [sonnet, sol]`.

Dispatch picks in this order: a `--tier` request, then the role's `default_tier`, then the pool. From the pool it drops members below the role's `floor` (a pool entirely below the floor is a config error), then takes the tier with the fewest attempts in the last 24 hours across all roles and runs, ties going to the cheaper tier. A dispatch tagged `reviews: <run_id>` prefers a runtime other than the run under review's, when one is usable. Unusable members are skipped; if none is usable, dispatch falls back as usual. The report's `tier_reason` field records the choice (`null` on older runs), and `costs by: runtime` (`--by runtime`, or the MCP `costs` tool) shows each runtime's share of runs.

```yaml
weights: {light: [free-cloud, luna], standard: [free-cloud, luna, sonnet], heavy: [sonnet, sol]}
agents: [explorer, dev, reviewer, tech-writer]
roles:
  dev:
    floor: luna
    grants: {network: true}
    prompt_append_file: roles/dev.md
  qa:
    grants: {signoff: true}   # host-side serve and QA sign-off tools
  reviewer:
    prompt_append: "Also check the project's review rules."
```

A docs or write role that needs host services, such as a database or dev server its tests use, can list `grants: {network: true, host_commands: ["mix test *"]}`. Claude runs these command patterns outside its sandbox, so on a docs role they can write outside `docs_paths`; `config check` warns about this. Read roles cannot have `host_commands`. Claude also installs a PreToolUse guard that denies a host command wrapped in a pipe, redirect, `&&`/`;` chain, `cd`, env prefix or `$(...)`, and tells the worker to run it bare, because only a bare call escapes the sandbox; `host_commands` patterns cannot contain parentheses or newlines.

Use `agents: []` to disable every built-in while keeping custom roles. A built-in patch may set any role field. `prompt` or `prompt_file` replaces its built-in prompt; `prompt_append` or `prompt_append_file` adds text after it, separated by a blank line. Give only one append field. Append files are resolved from `.maestro/`. Weights merge by key from `config.local.yml`, while a local `agents` list replaces the configured list.

A role can replace its weight pool with an explicit list of acceptable models:

```yaml
roles:
  dev:
    models: [free-cloud, luna, sonnet, sol]
  reviewer:
    models: [free-cloud, luna/gpt-6-luna, sonnet]
```

Each entry is a tier name, which expands to every model of that tier in listed order, or `tier/model`, naming one model on that tier. A model name may itself contain a `/` (`opencode/big-pickle`); an entry only splits at the first `/` when the text before it is a known tier name, so a model-only entry stays whole. `models` replaces the pool outright, and the role's `floor` does not apply to it — the list is already the role's explicit choice — but `default_tier` and an explicit `--tier` still win over it, as with a pool. `config.local.yml` replaces a role's `models` as a whole, like other role fields. This repo's `dev` and `reviewer` set `models: [free-cloud, luna, sonnet, sol]`, keeping their `floor: luna` for `--tier` and fallback checks.

Rotation picks a model, not just a tier: dispatch launches the chosen (tier, model) pair itself, never a tier's first-listed model by default. Candidates split into two classes: *prepaid* — a tier whose `price` is all zero, or whose runtime has `billing.<runtime>.mode: subscription` — and *api*, everything else; api candidates are only considered when no prepaid candidate is usable. Within the active class: once any runtime in `billing` is in subscription mode, candidates are scored by tokens (`tok_input + tok_output + tok_cache_write` over the last 24 hours, cache reads excluded), first choosing the runtime with the lowest load, then the (tier, model) with the lowest load within it (ties go to ladder order, then the tier's model order); an attempt still missing token counts is estimated at its runtime's mean tokens per counted attempt, or the mean across all runtimes, or 0 with no data at all. With no runtime in subscription mode, candidates are scored by attempt count instead, as before. A `reviews: <run_id>` dispatch still prefers a usable candidate on a different runtime before either of these steps runs.

Mark a runtime's subscription in `billing`, usually in the git-ignored `.maestro/config.local.yml`:

```yaml
billing:
  claude:
    mode: subscription
    plan: Max
  codex:
    mode: api
```

With this, `claude`'s subscription tokens are balanced over 24 hours against `opencode`'s free tiers before anything on `codex` runs, since `codex` stays billed per token. `tier_reason` on each report names the class, the metric and the comparison, for example `rotation (subscription, 24h tokens): luna gpt-6-luna; codex 1.2M vs claude 3.4M, opencode 0.3M; api held back: sol`. Track spend and the rotation's actual split per runtime with `maestro costs --by runtime` (or the MCP `costs` tool with `by: "runtime"`).

The roster and each agent's weight are in [`agents/agents.yml`](../agents/agents.yml). Selection and built-in patching are implemented in [`src/config/builtin.ts`](../src/config/builtin.ts); field validation is in [`src/config/schema.ts`](../src/config/schema.ts), and overlay merging is in [`src/config/merge.ts`](../src/config/merge.ts). Tier selection and floor behavior are implemented in [`src/routing/resolve.ts`](../src/routing/resolve.ts); pools and the derived default in [`src/config/pools.ts`](../src/config/pools.ts), with role-pool derivation in [`src/config/load.ts`](../src/config/load.ts). Candidate ranking and billing classes are implemented in [`src/routing/rotate.ts`](../src/routing/rotate.ts); usage counts come from `Store.modelUsage` in [`src/store/store.ts`](../src/store/store.ts). See also the [built-in agents design](superpowers/specs/2026-10-20-maestro-bmad-agents-design.md#tier-resolution), the [tier pools design](superpowers/specs/2026-10-20-maestro-tier-pools-design.md) and the [model rotation design](superpowers/specs/2026-10-21-maestro-model-rotation-design.md).

### Balancing subscription runtimes by budget

`maestro tune` (or the MCP `tune` tool) reports, and optionally nudges, how rotation splits work across subscription runtimes, so one runtime doesn't burn through its plan early while another sits unused. `maestro balance-agents` and MCP `balance_agents` remain deprecated aliases; they return the same output and add a deprecation warning (on stderr for the CLI, or as `warning` in the MCP result):

```
maestro tune [--dry-run] [--json] [--set runtime=weight]... [--clear runtime]...
```

- `--dry-run` computes the table without writing anything — no refreshed snapshot, no persisted override — so you can probe `--set` hypotheticals or re-check repeatedly without changing state.
- `--json` prints `{ runtimes, excluded }` instead of the table.
- `--set runtime=weight` (repeatable) stores a multiplier on that runtime's rate, persisted in the local store (not `maestro.yml`) until cleared; `--clear runtime` (repeatable) removes it. Both reject an unknown or non-subscription runtime. Without `--dry-run`, `--set`/`--clear` persist immediately; with it, they only affect this one invocation's printed table.

Without flags, `maestro tune` refreshes subscription snapshots and prints the table. CLI tune skips Grok's live probe and prints `grok: live probe skipped; dispatch and maestro mcp refresh it` on stderr; it shows Grok's stored snapshot or configured fallback. MCP `tune` probes Grok when a refresh is due. Dispatch also refreshes Grok's live billing snapshot. If that probe fails or times out, Maestro uses `billing.grok.budget` when configured, otherwise it keeps the previously stored snapshot. The `/maestro:tune` skill walks through a dry run, explains the table and asks before applying changes.

Each subscription runtime needs a way to measure its remaining budget:
- `claude` reads the `rate_limit_event` recorded in the attempt's own log.
- `codex` reads the Codex rollout file for the attempt's session, under `CODEX_HOME` (defaults to `~/.codex`).
- Every other runtime with no live billing probe needs a configured budget: `billing.<runtime>.budget: { tokens, window }`, `window` one of `"5h"` or `"7d"`. Maestro tracks usage itself (its own recorded tokens over a rolling window anchored to now) and compares it against `tokens`, usually in the git-ignored `.maestro/config.local.yml`:

```yaml
billing:
  grok:
    mode: subscription
    budget: {tokens: 2000000, window: "7d"}
  codex:
    mode: subscription
  claude:
    mode: subscription
```

Grok's live probe runs during dispatch and MCP `tune`; CLI `maestro tune` skips it as described above. A runtime with no usable snapshot and no configured `budget` shows `source: none` in the table and keeps its position in load-order rotation — it is never budget-ranked. Snapshots at least six hours old are stale: the table marks them `stale`, shows their previous binding-window details, and leaves their proposed share unavailable. Rotation does not use stale snapshots to rank budgets.

The ranking metric, `R`, is each runtime's *share of budget left, divided by hours until that budget resets* — not just how much is left, but how fast it needs to be spent before the window closes, using whichever of a runtime's windows is tightest (the **binding window**). A runtime close to reset with headroom left ranks ahead of one with more headroom but days to go, since it has less time to use what it has. The near-reset boost is damped: a window never counts as resetting sooner than 24 hours away, or its full length if that is shorter (so a 5h window's `R` never exceeds its remaining share over 5h). Without the floor, `R` would grow without bound as a reset nears.

Worked example: grok is 5% used on a 7d window with 1 day (24h) left: `R = (1 - 0.05) / 24 ≈ 0.0396/h`. Codex is 50% used on a 7d window with 168h left: `R = 0.5 / 168 ≈ 0.00298/h`. Claude has two windows — 5h at 20% used with 2h left, and 7d at 68% used with 120h left — and takes the lower of the two: `min(0.8/2, 0.32/120) = min(0.4, 0.00267) ≈ 0.00267/h`, bound by its 7d window. Normalized against each other, grok ends up with roughly 88% of the proposed share, codex roughly 7%, claude roughly 6% — grok dominates even though it's the *least*-used of the three, because it's also the closest to losing its headroom. A runtime within `rotate()`'s existing rate-limit cooldown is treated as `R = 0` regardless of its windows, until the cooldown expires or the window resets.

This runs automatically on every dispatch pick, not just when you run the command: `rotate()` reorders only subscription candidates with a usable budget signal, trading places with each other by ascending 24h runtime token load divided by `R`. `R` therefore weights the load rather than overriding it: each runtime's load settles in proportion to its `R`, so a runtime with twice the `R` takes about twice the work, and a lower-`R` runtime with budget left still gets its share. Ties go to the higher `R`, then the usual load order. A runtime with `R = 0` (rate-limited or exhausted) sorts last among them. Free tiers and subscription runtimes with no usable signal keep their existing load-order position — a budgeted runtime can move ahead of or behind another measured one, but never crosses a free tier or an unmeasured runtime. API-billed runtimes are unaffected and stay last, as elsewhere in rotation. `tier_reason`/`why` gains a `; budget R: ...` suffix listing subscription runtimes in post-reorder order, even when no candidate moved. Each entry gives its measured daily rate and window age, or `rate-limited`, `stale (<age>)`, `reset` or `no data` when it cannot be measured.

An override set with `--set` multiplies `R` directly (`--set codex=2` doubles codex's effective rate) and lives in the store, so it survives until `--clear`, not in `.maestro/config.yml`.

The table's columns: `runtime`; `source` (`cli`, `configured`, `rate_limited`, `stale`, or `none`); `window`, the binding window's name (e.g. `5h` or `7d`, including for a configured budget); `used`, that window's used fraction; `resets in`, hours or days until it resets (`rolling` for a configured budget, which has no fixed reset instant); `R %/day`, the rate as a daily percentage; `current share`, each runtime's share of the last 20 concluded picks among subscription runtimes; `new share`, the proposed share from `R` (`—` when unavailable; `0` for a rate-limited runtime, which is included). Implemented in [`src/budget/tune.ts`](../src/budget/tune.ts), [`src/budget/sources/grok.ts`](../src/budget/sources/grok.ts), [`src/budget/effective.ts`](../src/budget/effective.ts) (`sustainableRate`) and the budgeted reorder in [`src/routing/rotate.ts`](../src/routing/rotate.ts).

## Claude Code

Load the plugin from this repo for a session (it registers the MCP server and the `maestro-dispatch` skill):

```
claude --plugin-dir ./plugin
```

The plugin includes `maestro-dispatch`, `start`, `configure`, `ports`, `tune`, `idea`, `pull-request`, `prd` and `feature-start`. `tune` reviews and rebalances subscription runtime budgets; `idea` shapes a raw idea into a concept before a PRD; `pull-request` opens a PR for a finished branch and drives its checks to green; `prd` and `feature-start` run the feature workflow (see "Feature workflow"). An installed plugin is a snapshot. After a version bump, refresh it with `claude plugin update maestro@maestro`.

Or register only the server, with a project `.mcp.json`:

```json
{"mcpServers":{"maestro":{"command":"maestro","args":["mcp"]}}}
```

## Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.maestro]
command = "maestro"
args = ["mcp"]
```

## OpenCode

In `opencode.json`:

```json
{
  "mcp": {
    "maestro": {
      "type": "local",
      "command": ["maestro", "mcp"],
      "enabled": true
    }
  }
}
```

OpenCode has no OS sandbox, so Maestro confines workers with permission rules in `OPENCODE_CONFIG_CONTENT`. `read` denies the edit tools. `docs` denies edits outside the configured `docs_paths`. `write` sets no rules. The shell stays available at every access level, so `read` and `docs` roles (for example `qa`) can run tests. Shell commands are not confined, so they can still write anywhere in the checkout. `config check` warns about this.

## Grok Build

Install the `grok` CLI and make it available on `PATH`. Maestro detects it with `grok --version` and checks runtime availability by probing `grok` on `PATH`. Authenticate with `grok login`, or provide `XAI_API_KEY` to the worker environment.

Maestro supports Grok 1.x only; pin it, for example with `mise use -g grok@1.0.100`. Grok 2.x runs headless prompts on its background service, which refuses the `--agent` file that carries each worker's role prompt, MCP server and hooks. Grok 2.0.9 cannot take those per run any other way. When a Grok attempt fails before its first turn, as every attempt on 2.x does, Maestro counts it as `model_unavailable` and moves the run to the role's next candidate or a higher tier. On 2.x, the report says to pin 1.x.

For example, these tier entries match this repo's Grok models and context size. Grok Build does not report prices in the CLI, so the per-million token prices are placeholders for cost reporting:

```yaml
tiers:
  - name: grok-fast
    runtime: grok
    models: [grok-4.7-build-fast]
    context: 256000
    price: {input: 6, output: 30, cache_read: 1.5, cache_write: 6}
  - name: grok
    runtime: grok
    models: [grok-4.7]
    context: 256000
    price: {input: 3, output: 15, cache_read: 0.75, cache_write: 3}
```

Set the billing mode when Grok uses a subscription:

```yaml
billing:
  grok: {mode: subscription}
```

This makes Grok prepaid during rotation, like free tiers. When a subscription mode is configured, Maestro balances prepaid candidates by 24-hour token usage. Cost reports reflect the subscription billing mode; use `maestro costs --by runtime` to see usage and cost by runtime.

Maestro launches Grok headlessly with `grok -p <brief>` or `--prompt-file <path>` when a prompt file is supplied. It requests `streaming-messages-json`, selects the configured model, and uses `--permission-mode dontAsk` with explicit allow rules for the worker's Maestro MCP tools. Each attempt gets an agent file in the run directory containing the role prompt, worker MCP server configuration and hooks. Retries and resumed attempts get their own file. Resume uses Grok's `-r <session>` option. The CLI does not read the prompt from stdin.

### Confinement

| Role access | Grok sandbox | Enforcement |
| --- | --- | --- |
| `read` | `--sandbox read-only` | Kernel sandbox; write tools are disallowed. |
| `write` | `--sandbox workspace` | Kernel sandbox; workspace and temporary paths are writable. `network: false` is not enforced for workspace child processes. |
| `docs` | `--sandbox workspace` | Maestro PreToolUse hook allows file-tool writes only under configured `docs_paths`; subagent spawning and image/workflow tools are denied. Shell commands stay allowed so `docs` roles (for example `qa`) can run tests; they are not confined by the hook and can write anywhere in the workspace. `network: false` is not enforced for workspace child processes. This is tool-level enforcement, not kernel-level confinement. |

Grok cannot express all Maestro grants. `canProvide` refuses roles with `grants.writable` because the requested paths cannot be represented. It ignores `host_commands` because its workspace sandbox reaches host localhost without that grant; `config check` warns about this. For docs roles, literal paths and paths ending in `/**` are treated as directory roots; other glob patterns are matched by the guard. Paths containing `..` are refused. Maestro also refuses a docs launch if the guard is unavailable. The docs hook guards file-tool calls, not shell commands, and the workspace sandbox still allows writes to temporary paths. `config check` warns about this.

Maestro disables Grok's Claude and Cursor compatibility loading for each worker, so the worker does not inherit the user's Claude/Cursor hooks, MCP servers, agents, skills or rules:

```text
GROK_CLAUDE_HOOKS_ENABLED=0
GROK_CLAUDE_MCPS_ENABLED=0
GROK_CLAUDE_AGENTS_ENABLED=0
GROK_CLAUDE_SKILLS_ENABLED=0
GROK_CLAUDE_RULES_ENABLED=0
GROK_CURSOR_HOOKS_ENABLED=0
GROK_CURSOR_MCPS_ENABLED=0
```

Worker environment variables are opt-in. To pass the API key or a custom Grok home directory, add them to the top-level setting:

```yaml
env_passthrough: [XAI_API_KEY, GROK_HOME]
```

The unknown-model error wording is verified against the CLI. Rate-limit, authentication and context-window error wording has not been verified; Maestro's matching for those cases is based on generic patterns and may need adjustment as CLI output is confirmed. Grok's version check is `grok --version`.

## Check it works

From the project:

```
maestro dispatch explorer --tier free-cloud --brief-text "List the files in src/mux and say what each does."
```

Expect `status: "done"`, a non-empty `result` and recorded tokens.
