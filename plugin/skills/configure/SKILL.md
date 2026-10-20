---
name: configure
description: Use when creating or updating a project's Maestro configuration for the multiplexer, issue tracker, services and the dynamic ports rule.
---

# Configure Maestro

Configure `multiplexer`, `issue_tracker` and `services` in a project's Maestro files, and maintain its AGENTS.md dynamic ports rule. Never commit, edit other existing keys, or store credentials.

## Find the config

Run `git rev-parse --path-format=absolute --git-common-dir`. The parent of that directory is the main checkout root, including when called from a linked worktree. Use `<main>/.maestro/config.yml` for the committed config and `<main>/.maestro/config.local.yml` for gitignored machine overrides.

If `config.yml` does not exist, ask for one tier's name, runtime (`claude`, `codex`, or `opencode`), model, context length in tokens, and price per million tokens for input, output, cache read, and cache write. Write this minimal YAML, replacing the example values with the user's choices:

```yaml
version: 1
multiplexer: none
issue_tracker: {kind: github, repo: owner/name}
tiers:
  - name: starter
    runtime: codex
    models: [example-model]
    context: 128000
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
```

Set `multiplexer` to the chosen value when it belongs in `config.yml`; otherwise keep `none` there and write the chosen value in `config.local.yml`. When the tracker choice is `none`, omit `issue_tracker`. Include no roles. Every tier requires `name`, `runtime`, `models`, and `context`; the example also includes all four required price fields.

## Choose settings

Detect `herdr` with `command -v herdr` or `HERDR_ENV=1`, and `cmux` with `command -v cmux`; `none` is always available. Ask the user to choose `herdr`, `cmux`, or `none`. Mark the current value and detected availability. Then ask whether `multiplexer` belongs in the committed `config.yml` (shared with the team) or `config.local.yml` (only this machine). If moving the setting between files, remove its old entry so the chosen value takes effect.

Offer `github` or `none` for `issue_tracker`. For GitHub, use `git remote get-url origin` and pre-fill `repo` with `owner/name` only when the URL is a GitHub SSH or HTTPS remote; otherwise ask for `owner/name`. Check the name against the config's accepted pattern. `none` removes `issue_tracker`. Always edit this setting in committed `config.yml`; remove a local override of it if one exists so the choice takes effect.

Use the host's question tool when available (for example, `AskUserQuestion`), putting the recommended option first. Show current values and detected choices in the questions.

## Services

Ask which services the project runs and their default ports, prefilled from the existing `services` key. Write the `services` map to committed `config.yml` with a targeted edit, as with the other keys. Leave `ports` alone unless the user asks for a different range.

## AGENTS.md rule

In the main checkout's `AGENTS.md` (or `CLAUDE.md` if there is no `AGENTS.md`), add or replace a section headed `## Dynamic ports` with exactly this text:

```markdown
## Dynamic ports

Each git worktree gets its own ports for this project's services. In a
worktree, start services only on their assigned ports: read
`<NAME>_PORT` from the environment or `.env.worktree` at the worktree
root. Never hard-code a default port. If a service has no assigned port,
get one with the `maestro` MCP `ports` tool or `maestro ports <service>`
before starting it.
```

Replace the section if it exists; never duplicate or commit it.

## Edit and validate

Make targeted edits to the YAML lines for these keys only, preserving comments, ordering, and all other content. Add a missing key near related top-level keys. Do not rewrite the whole file. For a new config, create the minimal file described above.

Show the committed-file change from the main checkout with `git -C <main> diff -- .maestro/config.yml`. If `config.yml` was newly created and is untracked, show its full content with `cat <main>/.maestro/config.yml` because `git diff` omits it. When `config.local.yml` changed, show its content or changed lines directly from `<main>/.maestro/config.local.yml` because it is gitignored. Validate by loading the config with the `maestro` MCP `status` tool or `maestro status` CLI. Report any config error verbatim and offer to revert this skill's edit.

Show the AGENTS.md change from the main checkout with `git -C <main> diff -- AGENTS.md` (or `CLAUDE.md` when there is no AGENTS.md). Do not commit this change.
