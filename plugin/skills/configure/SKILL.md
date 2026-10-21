---
name: configure
description: Use when creating or updating a project's Maestro configuration for the multiplexer, issue tracker and services, and maintaining Maestro instructions in AGENTS.md.
---

# Configure Maestro

Configure `multiplexer`, `issue_tracker`, `services` and `workflow` in a project's Maestro files, and maintain its Maestro instructions block in AGENTS.md. Never commit, edit other existing keys, or store credentials.

## Find the config

Run `git rev-parse --path-format=absolute --git-common-dir`. The parent of that directory is the main checkout root, including when called from a linked worktree. Use `<main>/.maestro/config.yml` for the committed config and `<main>/.maestro/config.local.yml` for gitignored machine overrides.

If `config.yml` does not exist, ask for one tier's name, runtime (`claude`, `codex`, or `opencode`), model, context length in tokens, and price per million tokens for input, output, cache read, and cache write. Write this minimal YAML, replacing the example values with the user's choices:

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

Set `multiplexer` to the chosen value when it belongs in `config.yml`; otherwise keep `none` there and write the chosen value in `config.local.yml`. When the tracker choice is `none`, write `issue_tracker: {kind: none}`. Include no roles. Every tier requires `name`, `runtime`, `models`, and `context`; the example also includes all four required price fields.

## Choose settings

Detect `herdr` with `command -v herdr` or `HERDR_ENV=1`, and `cmux` with `command -v cmux`; `none` is always available. Ask the user to choose `herdr`, `cmux`, or `none`. Mark the current value and detected availability. Then ask whether `multiplexer` belongs in the committed `config.yml` (shared with the team) or `config.local.yml` (only this machine). If moving the setting between files, remove its old entry so the chosen value takes effect.

Offer `github` or `none` for `issue_tracker`. An absent setting means GitHub with the repo from `origin`. For GitHub, use `git remote get-url origin` to identify a GitHub SSH or HTTPS remote. Write `issue_tracker: {kind: github}` (or leave it absent if already absent) when using that repo. Write `repo` only when there is no GitHub origin or the user wants a different repo; ask for `owner/name` in either case and check it against the config's accepted pattern. For `none`, write `issue_tracker: {kind: none}`. Always edit this setting in committed `config.yml`; remove a local override of it if one exists so the choice takes effect.

Use the host's question tool when available (for example, `AskUserQuestion`), putting the recommended option first. Show current values and detected choices in the questions.

## Services

Ask which services the project runs and their default ports, prefilled from the existing `services` key. Write the `services` map to committed `config.yml` with a targeted edit, as with the other keys. Leave `ports` alone unless the user asks for a different range.

## Feature workflow

Ask for the project's test command and set `workflow.test_command` in committed `config.yml`. When the project has a worktree app, ask for its sign-off URL and set optional `workflow.signoff_url`; `${NAME}` placeholders resolve from `.env.worktree` (for example `${WEB_PORT}`). Preserve any existing workflow fields the user did not change. If QA tests write outside configured documentation paths, patch the `qa` role with `access: write` so verify mode can run them. Explain the broader access and use a targeted config edit.

## AGENTS.md instructions

After config validation, check the main checkout's `AGENTS.md`. If it does not exist, use `CLAUDE.md` when present, unless that file imports `@AGENTS.md`; in that case use `AGENTS.md`. If the target file does not exist, propose a new `AGENTS.md` with a `# <project name>` heading and the block.

Render the expected block from the fenced content of `agents-block.md` next to this skill: exclude the fence lines, include the lines from `<!-- maestro:begin` through `<!-- maestro:end -->` inclusive, and end with a newline. When `issue_tracker` kind is `none`, delete the paragraph starting `Track tasks` and the blank line after it. Compare exactly after normalizing CRLF to LF:

- **current**: exactly one `<!-- maestro:begin` line is followed by exactly one `<!-- maestro:end -->` line, and the block matches. Report it; make no edit.
- **outdated**: exactly one begin line is followed by exactly one end line, but the block differs.
- **broken**: one marker is missing, either marker is duplicated, or the markers are in the wrong order.
- **legacy**: no markers exist, but a `## Dynamic ports` section exists from an older configure run.
- **missing**: no markers or legacy section exist.

For outdated, broken, missing or legacy content, show the exact proposed change as a unified-diff-style preview, or the full content when creating a file. Ask with the host's question tool (`AskUserQuestion`): "Add/Update the Maestro block (Recommended)" or "Leave AGENTS.md unchanged" (substitute `CLAUDE.md` in the latter label when it is the target). Write only if the user chooses Add/Update.

For outdated content, replace only the lines from `<!-- maestro:begin` through `<!-- maestro:end -->`, inclusive. For broken content, remove every Maestro begin/end marker line and all content between each begin line and its following end line. For legacy content, also remove the old `## Dynamic ports` section, from its heading through the line before the next `#` or `##` heading or EOF. For broken, missing or legacy content, append the fresh block at EOF, separated from existing content by a blank line. Never duplicate the block, change other content, or commit.

## Edit and validate

Make targeted edits to the YAML lines for these keys only, preserving comments, ordering, and all other content. Add a missing key near related top-level keys. Do not rewrite the whole file. For a new config, create the minimal file described above.

Show the committed-file change from the main checkout with `git -C <main> diff -- .maestro/config.yml`. If `config.yml` was newly created and is untracked, show its full content with `cat <main>/.maestro/config.yml` because `git diff` omits it. When `config.local.yml` changed, show its content or changed lines directly from `<main>/.maestro/config.local.yml` because it is gitignored. Validate by loading the config with the `maestro` MCP `status` tool or `maestro status` CLI. Report any config error verbatim and offer to revert this skill's edit.

After writing, show the change from the main checkout with `git -C <main> diff -- AGENTS.md` (or `CLAUDE.md` when targeted). For a newly created untracked file, show its full content with `cat` instead. Do not commit this change.

For GitHub, after validation, run `maestro issue detect` or the `issue_detect` MCP tool and show the result for each kind. If any kind is `missing`, use the host's question tool to offer `maestro issue setup`. Explain that setup creates only missing `type:<kind>`, `severity:0` through `severity:3`, `priority:0` through `priority:3`, and `security` labels. If detection fails because `gh` is not logged in, tell the user to run `gh auth login`.

Recommend dispatching `triager` to file tickets. For each ref it returns in `needsPriority`, dispatch `pm` with `prioritise epic <ref>`.
