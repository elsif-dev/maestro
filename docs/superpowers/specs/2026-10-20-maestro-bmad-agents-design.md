# Maestro built-in BMad agents: design

Status: design approved in conversation 2026-10-20; awaiting written-spec
review. Builds on the core config design
(`2026-10-16-maestro-core-design.md`).

## Goal

Maestro ships a set of agents modelled on the BMad Method's personas, so a
controller can run the whole BMad flow through Maestro: brief, PRD, UX,
architecture, epics and stories, code, review. The agents are defined by
Maestro, not by each project. A project picks which ones it uses, maps them
onto its own tier ladder, and can patch or extend each one. They replace
this repo's four hand-written roles (`explorer`, `reviewer`, `ts-writer`,
`docs-writer`).

**Done means:**
- the automated tests below pass, with `npm test` and `npm run typecheck`
  green;
- this repo's `.maestro/config.yml` uses the built-ins and no longer
  defines the four custom roles;
- a live `maestro dispatch explorer` and `maestro dispatch dev` from this
  repo resolve to the expected tiers and prompts.

## Source

BMad Method, MIT, Copyright (c) 2025 BMad Code, LLC
(github.com/bmad-code-org/BMAD-METHOD). The roster follows V7 on `main`
(commit 61e01f8, 2026-10-18): six agents, Mary (analyst), John (PM), Sally
(UX designer), Winston (architect), Sofia (product owner) and Amelia
(developer). Upstream folded the scrum master, QA and quick-flow agents into
Amelia (v6.3.0) and retired Paige, the tech writer (v6.11.0).

Maestro keeps the personas but not BMad's runtime. BMad agents greet the
user, show a menu and wait; Maestro workers take a brief, do the work and
end with a report, asking questions through Maestro's ask flow. Each prompt
is therefore an original adaptation: the persona's role, identity and
principles, rewritten for a headless worker. `agents/NOTICE` carries the
MIT notice. The Maestro roles are not named "BMad" (upstream publishes a
`TRADEMARK.md`).

## Roster

All built-ins have `worktree: false`: workers run in the controller's
worktree.

| Agent | Persona | Access | Weight | Produces |
|---|---|---|---|---|
| `explorer` | Maestro's own | read | light | answers citing `path:line` |
| `analyst` | Mary | docs | standard | `brief`, `research`, `prfaq` docs |
| `pm` | John | docs | heavy | `prd` docs |
| `ux-designer` | Sally | docs | standard | `ux` docs |
| `architect` | Winston | docs | heavy | `architecture` docs |
| `po` | Sofia | docs | standard | `epic` and `story` docs: sliced, ordered, with acceptance criteria |
| `dev` | Amelia | write | heavy | code, test first; never commits |
| `reviewer` | Amelia's code review, split out | read | heavy | findings with `path:line`, severity, and a verdict |
| `tech-writer` | Paige | docs | light | project docs under `docs_paths` |

Upstream's dev agent reviews its own code. Maestro splits review into a
read-only `reviewer` so a review can never change the tree.

### Artifacts

Every BMad artifact lives at
`.maestro/docs/<type>/<yyyy>-<mm>-<dd>-<name>.md`, where `<type>` is one of
`brief`, `research`, `prfaq`, `prd`, `ux`, `architecture`, `epic` and
`story`. The prompts state this convention. Each agent reads the upstream
artifacts its brief names: the PM reads the brief, the architect reads the
PRD and UX docs, the PO reads the PRD and architecture, and dev reads the
story.

`.maestro/docs/**` is always appended to the effective `docs_paths`, so
docs-access agents can write artifacts without any project config. The
`tech-writer` and the planning agents can also write the project's own
`docs_paths`.

## Package layout

```
agents/
  agents.yml        # the nine definitions
  explorer.md  analyst.md  pm.md  ux-designer.md  architect.md
  po.md  dev.md  reviewer.md  tech-writer.md
  NOTICE
src/config/builtin.ts
```

`agents.yml` is a mapping from agent name to a role in today's
`RoleObject` shape, minus `floor` and `default_tier`, plus
`weight: light | standard | heavy`. Its `prompt_file` entries are relative
to `agents/`.

`src/config/builtin.ts` finds `agents/` from `import.meta.url`
(`../../agents` from both `src/config/` and `dist/config/`), parses it with
the same schema and reads the prompts. A broken built-in throws a
`ConfigError` naming `agents/agents.yml`. `package.json` `files` adds
`agents`.

## Project config

Two new top-level keys, both optional, both allowed in `config.yml` and
`config.local.yml`:

```yaml
weights: {light: free-cloud, standard: luna, heavy: sol}
agents: [explorer, dev, reviewer, tech-writer]
```

- `weights` maps each weight to a tier name. It may name any subset of
  the three weights.
- `agents` lists the built-ins this project uses. When it is omitted, all
  nine are enabled.

`roles:` keeps its meaning, with one change: a key that names an enabled
built-in is a **patch** over that built-in, and every field is optional.
Any other key is a full custom role, validated as today.

```yaml
roles:
  dev:
    floor: luna
    grants: {network: true}
    prompt_append_file: roles/dev.md
  reviewer:
    prompt_append: "Also check the AGENTS.md rules."
```

New role fields, valid on built-in patches and on custom roles:
- `weight`: `light`, `standard` or `heavy`.
- `prompt_append` or `prompt_append_file`: text added after the prompt,
  separated by a blank line. Give one or the other, not both.
  `prompt_append_file` is resolved from `.maestro/` with the same checks
  as `prompt_file`.

Setting `prompt` or `prompt_file` on a built-in replaces its persona
prompt.

### Merge order

The layers are the built-in, then `config.yml` `roles.<name>`, then
`config.local.yml` `roles.<name>`. Each layer merges over the one before
with the existing `mergeConfig` patch semantics:
- objects such as `grants` are replaced whole;
- `prompt` and `prompt_file` displace each other;
- `prompt_append` and `prompt_append_file` displace each other the same
  way.

`weights` from `config.local.yml` merges per key over `config.yml`.
`agents` from `config.local.yml` replaces the committed list.

### Tier resolution

For a role, the tier is the first of these that applies:
1. the requested `--tier`;
2. its `default_tier`;
3. `weights[role.weight]`;
4. otherwise the existing "no tier given and no default; pass --tier"
   error.

`floor` comes only from the role or patch, never from a weight. The loader
puts the weight-derived tier into `Role.default_tier`, so `resolve()` and
everything downstream are unchanged.

### Validation errors

Each error is attributed to the file that introduced the value, as today.
- `weights.<w>: unknown tier <t>`.
- `weights: unknown key <k>` for a key other than the three weights.
- `agents[i]: unknown agent <n>; known: <list>`.
- `roles.<n>: <n> is a built-in agent that is not enabled; add it to agents`.
- `roles.<n>.prompt_append: give prompt_append or prompt_append_file, not both`.
- The floor and default checks run on the merged role, so a weight-derived
  default below the role's floor is still reported. The error names the
  role and says the default came from `weights.<w>`.

## Projects with their own roles

Nothing breaks.
- **Custom roles:** they keep loading and sit alongside all nine
  built-ins.
- **A full role whose name is a built-in** (such as `reviewer` or
  `explorer`): it merges as a patch. It sets every required field, so it
  behaves as before. The only thing it inherits is the built-in's
  `weight`, which matters only once the project sets `weights`.
- **Opting out of built-ins:** a project that wants none sets `agents: []`.

## This repo's migration

`.maestro/config.yml`:
- Add `weights: {light: free-cloud, standard: luna, heavy: sol}`.
- Delete the four custom roles and replace them with patches:
  - `explorer: {floor: free-cloud}`.
  - `reviewer: {floor: luna, prompt_append_file: roles/reviewer.md}`.
  - `dev: {floor: luna, grants: {network: true}, prompt_append_file: roles/dev.md}`.
    Keep the comment explaining the network grant.
  - `tech-writer: {prompt_append_file: roles/tech-writer.md}`.
- Leave `docs_paths: ["docs/**"]` as is.

`.maestro/roles/`:
- `dev.md` holds the repo-specific half of today's `ts-writer.md`:
  erasable TypeScript, AGENTS.md, `npm test`, no dependencies, network for
  localhost only, don't commit.
- `reviewer.md` holds the repo-specific checks from today's `reviewer.md`:
  spec, plan, AGENTS.md, erasable TypeScript.
- `tech-writer.md` holds the repo docs style from today's `docs-writer.md`.
- `ts-writer.md`, `docs-writer.md` and `explorer.md` are deleted.

Other files:
- **AGENTS.md "Dispatching work":** the role list becomes `explorer`,
  `reviewer`, `dev` and `tech-writer`, plus a note that the planning
  agents (`analyst`, `pm`, `ux-designer`, `architect`, `po`) are
  available.
- **`docs/setup.md`:** a section on built-in agents, `weights`, `agents`
  and the prompt append fields.
- **`test/config/repo-config.test.ts`:** follows the new config.

Test fixtures that define `ts-writer` and similar roles stay: they test
custom roles, which still work.

## Merge conflicts with `feat/start-work`

That branch changes `.maestro/config.yml`, `.gitignore`, the AGENTS.md
"Dispatching work" section, the docs and the plugin skills.
1. **`.maestro/config.yml`:** it adds `worktree: false` to `ts-writer` and
   `docs-writer`, which this branch deletes. Keep this side; built-ins
   already default to `worktree: false`.
2. **AGENTS.md "Dispatching work":** both branches edit it. Merge by hand,
   keeping that branch's workflow text and this branch's role names.
3. **Docs and plugin skills:** if they name `ts-writer` or `docs-writer`,
   rename them to `dev` and `tech-writer` after both land. This branch does
   not touch the plugin skills.

## Testing

All tests use `node --test`, are written first, and use no real model CLI.
- **Built-ins:** `agents/agents.yml` parses; all nine agents exist with the
  access, weight and `worktree: false` in the roster table; every prompt
  file exists and is non-empty; `package.json` `files` includes `agents`.
- **Loading:** a project with no `roles:` and no `agents:` gets all nine.
  `agents: [dev]` gets only `dev` plus the project's custom roles.
- **Patches:** a project patch over a built-in changes only the fields it
  sets. `prompt` replaces the persona prompt. `prompt_append` and
  `prompt_append_file` append. A `config.local.yml` patch layers over the
  `config.yml` patch.
- **Errors:** a patch on a disabled built-in; an unknown agent in `agents`;
  an unknown tier in `weights`; both append fields given; a missing
  `prompt_append_file`.
- **Tiers:** `default_tier` beats `weights`; `weights` applies when there is
  no `default_tier`; no weight mapping gives the existing error; a
  weight-derived default below the floor is an error.
- **Paths:** `.maestro/docs/**` appears in the loaded `docs_paths`.
- **Repo config:** this repo's config loads and its four roles resolve to
  the expected tiers.

## Out of scope

- BMad's interactive menus, customize.toml layers, and the TEA module.
- Tracking the backlog in the configured `issue_tracker`.
- Any change to dispatch, runtimes or the MCP tools beyond what the loader
  hands them.
- Updating the plugin skills.
