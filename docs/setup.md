# Setting up Maestro

Maestro is a CLI (`maestro`) and an MCP server (`maestro mcp`). Register the server with each host you dispatch from. The server finds the project from its working directory, so hosts must launch it in the project.

There is a second, per-run MCP server, `maestro mcp --worker`: it gives a dispatched worker its `ask`, `inbox` and `send` tools, scoped to that one run by a token in its env. You never register or launch this one yourself — Maestro's runtime adapters inject it into each worker's own launch (argv, MCP config and env) automatically.

## Install

```
npm ci
npm run build
npm link        # puts `maestro` on PATH
```

Each project needs `.maestro/config.yml`. This repo's own config is the reference example. Create `.maestro/config.yml` by hand (copy this repo's `.maestro/config.yml` and adapt it), then validate it with `maestro config check`.

The `maestro:configure` skill can set the multiplexer and `issue_tracker` (see [Issue tracking](#issue-tracking)).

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
maestro issue comment REF (--body FILE|- | --body-text T)
maestro issue search TEXT [--kind K] [--state open|closed|all] [--limit N]
maestro issue update REF [--title T] [--body FILE|- | --body-text T] [--state S] [--kind K]
                     [--severity N|none] [--priority N|none] [--add-label L]... [--remove-label L]... [--assignee L]... [--no-assignees]
```

All ten print JSON on stdout, and each has a matching MCP tool: `issue_detect`, `issue_setup`, `issue_create`, `issue_get`, `issue_relations`, `issue_link`, `issue_unlink`, `issue_comment`, `issue_search`, `issue_update`.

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

### Start a feature in its own worktree

Start each task, feature or bug with `maestro start` (or the MCP `start_work` tool). It creates a named worktree and starts a Claude controller session there with the prompt; when the configured multiplexer cannot host it, the result includes a command to run manually. Maestro appends a short section telling the controller to coordinate with parallel worktrees and their sessions. Pass `--report-to NAME` (or MCP `report_to`) to name the main session that should receive its completion report. The controller dispatches its workers from its worktree.

```sh
maestro start feat/my-change --prompt "Implement my change and review it."
maestro start --issue '#42'
```

With `--issue REF` (or `issue` in `start_work`), Maestro derives the branch from the issue kind, number and title, and builds the controller prompt from its URL, title and body. You can still supply a branch or prompt to override those defaults. After creating the worktree, it assigns the issue to the current `gh` user, adds `status:in-progress` plus any `issue_labels` supplied in MCP, and comments with the branch name. If claiming fails, Maestro warns and continues starting work. `remove_worktree` removes only `status:in-progress`; extra labels such as `stage:design` stay. It also unassigns the current user when the branch has not been merged.

### Run a role in a worktree

Set `worktree: true` on a `docs` or `write` role to isolate its run. Override the role for one CLI dispatch with `--worktree` or `--no-worktree`; the MCP `dispatch` tool accepts the optional `worktree` boolean. This repo links `node_modules` into each worktree through the top-level `worktree_links` setting.

Maestro creates the worktree at `.maestro/worktrees/<run-id>` on branch `maestro/<run-id>`, based on the dispatcher's checkout HEAD. Uncommitted changes are not copied. When the run concludes, Maestro commits leftover changes, removes the worktree and keeps the branch. Review the report's `worktree.base` and `worktree.branch` with `git diff <base>..<branch>`, then merge the branch when ready.

## Built-in agents

Maestro provides ten agents. If `agents` is omitted, all ten are enabled; set it to a list to select a subset. `roles` entries matching enabled built-ins patch those agents. Other `roles` entries remain custom roles.

The personas are adaptations from the BMad Method, MIT, Copyright (c) 2025 BMad Code, LLC ([upstream project](https://github.com/bmad-code-org/BMAD-METHOD)); see [`agents/NOTICE`](../agents/NOTICE).

| Name | Persona | Access | Weight | Produces |
| --- | --- | --- | --- | --- |
| `explorer` | Maestro's own | read | light | Answers citing `path:line` |
| `analyst` | Mary | docs | standard | `brief`, `research`, `prfaq` docs |
| `pm` | John | docs | heavy | `prd` docs |
| `ux-designer` | Sally | docs | standard | `ux` docs |
| `architect` | Winston | docs | heavy | `architecture` docs |
| `po` | Sofia | docs | standard | `epic` and `story` docs, sliced and ordered with acceptance criteria |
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
  reviewer:
    prompt_append: "Also check the project's review rules."
```

Use `agents: []` to disable every built-in while keeping custom roles. A built-in patch may set any role field. `prompt` or `prompt_file` replaces its built-in prompt; `prompt_append` or `prompt_append_file` adds text after it, separated by a blank line. Give only one append field. Append files are resolved from `.maestro/`. Weights merge by key from `config.local.yml`, while a local `agents` list replaces the configured list.

The roster and each agent's weight are in [`agents/agents.yml`](../agents/agents.yml). Selection and built-in patching are implemented in [`src/config/builtin.ts`](../src/config/builtin.ts); field validation is in [`src/config/schema.ts`](../src/config/schema.ts), and overlay merging is in [`src/config/merge.ts`](../src/config/merge.ts). Tier selection and floor behavior are implemented in [`src/routing/resolve.ts`](../src/routing/resolve.ts); pools and the derived default in [`src/config/pools.ts`](../src/config/pools.ts), with role-pool derivation in [`src/config/load.ts`](../src/config/load.ts). Usage counts come from `Store.tierUsage` in [`src/store/store.ts`](../src/store/store.ts). See also the [built-in agents design](superpowers/specs/2026-10-20-maestro-bmad-agents-design.md#tier-resolution) and the [tier pools design](superpowers/specs/2026-10-20-maestro-tier-pools-design.md).

## Claude Code

Load the plugin from this repo for a session (it registers the MCP server and the `maestro-dispatch` skill):

```
claude --plugin-dir ./plugin
```

The plugin includes `maestro-dispatch`, `start`, `configure`, `ports`, `idea`, and `pull-request`; `idea` shapes a raw idea into a concept before a PRD, and `pull-request` opens a PR for a finished branch and drives its checks to green. An installed plugin is a snapshot. After a version bump, refresh it with `claude plugin update maestro@maestro`.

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

## Check it works

From the project:

```
maestro dispatch explorer --tier free-cloud --brief-text "List the files in src/mux and say what each does."
```

Expect `status: "done"`, a non-empty `result` and recorded tokens.
