---
name: configure
description: Use when creating or updating a project's Maestro configuration for the multiplexer, issue tracker and services, and maintaining Maestro instructions in AGENTS.md.
---

# Configure Maestro

Configure `multiplexer`, `issue_tracker`, `services` and `workflow` in a project's Maestro files, and maintain its Maestro instructions block in AGENTS.md. Never commit, edit other existing keys, or store credentials.

## Find the config

Run `git rev-parse --path-format=absolute --git-common-dir`. The parent of that directory is the main checkout root, including when called from a linked worktree. Use `<main>/.maestro/config.yml` for the committed config and `<main>/.maestro/config.local.yml` for gitignored machine overrides.

If the target is a workspace (basename ends in `-workspace` or it contains a `services/` directory), go to `## Workspace` first and print the detect summary before asking any other question or writing config; return to the usual config steps for the workspace repo's own config only after, or as the user chooses.

If `config.yml` does not exist, ask for one tier's name, runtime (`claude`, `codex`, `opencode`, or `grok`), model, context length in tokens, and price per million tokens for input, output, cache read, and cache write. Detect Grok Build with `grok` on PATH (`grok --version`); users can authenticate with `grok login` or `XAI_API_KEY`. For grok.com subscribers, set `billing.grok: {mode: subscription}`. Write this minimal YAML, replacing the example values with the user's choices:

```yaml
version: 1
multiplexer: none
issue_tracker: {kind: github}
tiers:
  - name: starter
    runtime: codex
    models: [example-model]
    context: 128000
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
```

For example, an optional Grok Build tier could be:

```yaml
- name: grok
  runtime: grok
  models: [grok-4.7]
  context: 256000
  price: {input: 3, output: 15, cache_read: 0.75, cache_write: 3} # placeholder prices per million tokens
```

Set `multiplexer` to the chosen value when it belongs in `config.yml`; otherwise keep `none` there and write the chosen value in `config.local.yml`. When the tracker choice is `none`, write `issue_tracker: {kind: none}`. Include no roles. Every tier requires `name`, `runtime`, `models`, and `context`; the example also includes all four required price fields.

## Choose settings

Detect `herdr` with `command -v herdr` or `HERDR_ENV=1`, and `cmux` with `command -v cmux`; `none` is always available. Ask the user to choose `herdr`, `cmux`, or `none`. Mark the current value and detected availability. Then ask whether `multiplexer` belongs in the committed `config.yml` (shared with the team) or `config.local.yml` (only this machine). If moving the setting between files, remove its old entry so the chosen value takes effect.

Offer `github` or `none` for `issue_tracker`. An absent setting means GitHub with the repo from `origin`. For GitHub, use `git remote get-url origin` to identify a GitHub SSH or HTTPS remote. Write `issue_tracker: {kind: github}` (or leave it absent if already absent) when using that repo. Write `repo` only when there is no GitHub origin or the user wants a different repo; ask for `owner/name` in either case and check it against the config's accepted pattern. For `none`, write `issue_tracker: {kind: none}`. Always edit this setting in committed `config.yml`; remove a local override of it if one exists so the choice takes effect.

Use the host's question tool when available (for example, `AskUserQuestion`), putting the recommended option first. Show current values and detected choices in the questions.

## Services

Ask which services the project runs and their default ports, prefilled from the existing `services` key. Write the `services` map to committed `config.yml` with a targeted edit, as with the other keys. Leave `ports` alone unless the user asks for a different range.

## Workspace

When the target directory's basename ends with `-workspace` or it contains a `services/` directory, treat it as a workspace repo. Pass `cwd` as the workspace directory to every `workspace_*` tool call (or the equivalent `maestro workspace` CLI command).

This is the one exception to this skill's "Never commit" rule (top of file and "AGENTS.md instructions"): `workspace_commit` commits only `.maestro/workspace.yml` and the workspace repo's own `.gitignore` inside that workspace repo. Every other edit this skill makes (`config.yml`, `config.local.yml`, `AGENTS.md`, a service's `.gitignore` link-file line) stays uncommitted.

1. **Detect.** Call `workspace_detect`. Print its full summary before asking anything: each service with path and configured/unconfigured state, skipped non-git `services/` children, proposed order with each edge's `reason`, a cycle warning when `cycle` is non-empty, and the proposed docs home. Include each service's proposed or already-confirmed recipe, field provenance, width, expected RSS in MiB, and notes, including for unconfigured services so the user sees any proposal before deciding whether to configure it. If `diff` is present (re-run), show added/removed/unchanged services and state that unchanged services keep their prior confirmed order and prior docs home/`stackIdleTimeout`/`controllerCap`. When `orderConflicts` is non-empty, surface each dropped edge and its reason to the user — the prior confirmed order was kept over that edge.
2. **Order.** Ask with `AskUserQuestion`, one question at a time with the recommended option first, to confirm or edit the proposed order. Include the per-edge reasons, any cycle warning, and any `orderConflicts` in the context.
3. **Docs home.** Ask with `AskUserQuestion` (recommended option first) to confirm the docs home, recommending the `docsHome` returned by `workspace_detect` (it carries over the previously confirmed value on re-run; `docs/` on a first run). Keep it unless the user changes it. If the user picks another path, call `workspace_validate_docs_home` before accepting it; on rejection show the reason inline, write nothing, and ask the same docs-home question again until a git-backed path is chosen. Never call `workspace_commit` during this step.
4. **Unconfigured services.** For each service where `configured` is false, ask one `AskUserQuestion` at a time (recommended option first): configure now, or exclude. If configure now, run this skill's normal configure flow in that service's repo, then return to the workspace flow.
5. **Stack recipe.** For each service with `include: true` and `configured: true`, review its recipe state after step 4. Ask one `AskUserQuestion` at a time.

   | State | Show | Options (recommended first) |
   | --- | --- | --- |
   | Already confirmed | Saved fields; say a differing fresh proposal is ignored unless edited. | Keep already-confirmed recipe (recommended), edit recipe, skip recipe |
   | No start | Proposal fields; explain it cannot be saved until a start command is entered. | Edit recipe (recommended), skip recipe. Never offer confirm. |
   | Start and health | All fields, file provenance and notes. State that confirming starts nothing. | Confirm this recipe (recommended), edit recipe, skip recipe |
   | Start without health | All fields, file provenance and notes. Include: “Without a health check, Maestro cannot report this stack as running.” State that confirming starts nothing. | Edit recipe (recommended), confirm without health check, skip recipe |
   | No proposal | Say no supported source was found; ask nothing. | None |

   Edit one field at a time, offering its current value as the default:
   - **start:** must be a non-empty command.
   - **stop / health:** may be cleared or left empty; omit an empty field from the recipe rather than storing `""`.
   - **ports:** comma-separated whole numbers from 1 through 65535; blank means no ports, and an empty item in a list is invalid. For an invalid port, show exactly `Invalid port <value>: ports must be whole numbers from 1 through 65535.`
   - **width / expected RSS:** positive whole numbers. Show exactly `Invalid <width|expected RSS> “<value>”: enter a positive whole number.` Substitute the field name and entered value.

   - **Validation error:** preserve all other edits and re-ask only the failed field.
   - **After a valid edit:** once all fields validate and `start` is non-empty, offer confirm edited recipe (recommended), keep editing, or skip recipe.
   - **Copy into the plan:** for a proposal, copy `start`, `stop`, `health`, `ports` and `width`; copy `rssBytes` as bytes into `rss_bytes`. For an edited recipe, convert expected RSS from MiB by multiplying by `1024 * 1024` for `rss_bytes`. Keep an already-confirmed recipe as-is. Never put `sources` or `notes` in the plan.
   - **Skip:** omit a never-saved proposal from the plan. For an already-confirmed recipe, omit it from the plan so it is removed from the next `workspace.yml`. Tell the user the service remains included; for an already-confirmed recipe, say it will be removed from `workspace.yml`, otherwise say no recipe was added.
6. **Add services.** Ask with `AskUserQuestion` (recommended option first) whether to add another service by clone URL or local path, or continue. If adding, call `workspace_clone` (`url`, optional `name`), then run `workspace_detect` again and loop back through steps 1-6 for the updated result. Keep recipe choices already made in this session; ask about only new services or services whose proposal changed.
7. **Commit.** Assemble a `WorkspacePlan` (`services`: `{path, include}` entries in confirmed order, no `configured` field; add a recipe only for a confirmed, edited or kept recipe, copying its fields as described in step 5; `docsHome`; include `stackIdleTimeout`/`controllerCap` when confirmed/carried over) and call `workspace_commit`. Print the `CommitResult` summary: `workspace.yml` path and commit SHA, linked services, `.gitignore` lines added (service-side link-file lines were added but left uncommitted), excluded services with reasons and how they can join later, and services with recipes versus services without recipes. Skipping leaves the service included; skipping an already-confirmed recipe removes it from `workspace.yml`. State that no stack was started.

## Feature workflow

Ask for the project's test command and set `workflow.test_command` in committed `config.yml`. When the project has a worktree app, ask for its sign-off URL and set optional `workflow.signoff_url`; `${NAME}` placeholders resolve from `.env.worktree` (for example `${WEB_PORT}`). Preserve any existing workflow fields the user did not change. If QA tests write outside configured documentation paths, patch the `qa` role with `access: write` so verify mode can run them. Explain the broader access and use a targeted config edit.

## AGENTS.md instructions

After config validation, call the `configure_check` MCP tool (fall back to `maestro configure check --json` when the tool is unavailable) to get a Report for the main checkout's `AGENTS.md` or `CLAUDE.md`.

Use the Report's `block` classification:

- **current**: report it; make no edit.
- **outdated**: the block differs from what the current rules and facts render.
- **broken**: a marker is missing, duplicated, or the markers are in the wrong order.
- **legacy**: no markers exist, but an old `## Dynamic ports` section does.
- **missing**: no markers or legacy section exist.

For anything but current, show the block diff built from the Report's `proposed` against the file's current content. Explain each entry in `missing` and `removed` with its `since` (and, for `removed`, that the rule no longer applies); call out `edited` when set, meaning the block was hand-edited since it was last stamped. List each entry in `conflicts` as `line N: text → suggestion`.

Ask with the host's question tool (`AskUserQuestion`), recommended option first:

- **Apply the block update (Recommended)** — write `proposed` for the block only.
- **Apply block + selected suggestions** — write `proposed`, then ask a follow-up multiSelect over `conflicts` and make a targeted line edit for each one selected.
- **Leave unchanged** — make no edit.

Never edit outside the block unless the user selected that conflict's suggestion. Show the change with `git diff` from the main checkout. Never commit. If the SessionStart hook's nudge brought you here, mention that it fired because the block is out of date or has conflicts.

## Edit and validate

Make targeted edits to the YAML lines for these keys only, preserving comments, ordering, and all other content. Add a missing key near related top-level keys. Do not rewrite the whole file. For a new config, create the minimal file described above.

Show the committed-file change from the main checkout with `git -C <main> diff -- .maestro/config.yml`. If `config.yml` was newly created and is untracked, show its full content with `cat <main>/.maestro/config.yml` because `git diff` omits it. When `config.local.yml` changed, show its content or changed lines directly from `<main>/.maestro/config.local.yml` because it is gitignored. Validate by loading the config with the `maestro` MCP `status` tool or `maestro status` CLI. Report any config error verbatim and offer to revert this skill's edit.

After writing, show the change from the main checkout with `git -C <main> diff -- AGENTS.md` (or `CLAUDE.md` when targeted). For a newly created untracked file, show its full content with `cat` instead. Do not commit this change.

For GitHub, after validation, run `maestro issue detect` or the `issue_detect` MCP tool and show the result for each kind. If any kind is `missing`, use the host's question tool to offer `maestro issue setup`. Explain that setup creates only missing `type:<kind>`, `severity:0` through `severity:3`, `priority:0` through `priority:3`, and `security` labels. If detection fails because `gh` is not logged in, tell the user to run `gh auth login`.

Recommend dispatching `triager` to file tickets. For each ref it returns in `needsPriority`, dispatch `pm` with `prioritise epic <ref>`.
