# Maestro ports: design

Status: design approved in conversation 2026-10-20; awaiting written-spec
review. Builds on the worktrees spec (`2026-10-19-maestro-worktrees-design.md`)
and the `create_worktree` / `start_work` tools.

## Goal

Several worktrees of one repo can run their dev services (web, api, postgres,
…) at the same time without fighting over ports. `ports(...services)` gives
each linked worktree its own block of ports, chosen deterministically from the
branch name, recorded in Maestro's store and in a `.env.worktree` file at the
worktree root. Creating a worktree assigns the project's services
automatically and hands the ports to the new controller. `maestro:configure`
records the project's services and adds a rule to the project's AGENTS.md
that services in a worktree use their assigned ports, never hard-coded
defaults.

**Done means:**
- the automated tests below pass, with `npm test` and `npm run typecheck`
  green;
- in this repo, `maestro ports web api --branch demo/a` and `--branch demo/b`
  print different, stable ports, and running each again prints the same
  ports.

## Prior art

Shin (`~/Code/shin/lib/shin/dev/lib/shin/dev/ports.rb`) gives each worktree
the lowest free block of ports, where free means no sibling worktree's
`.env.worktree` claims it and nothing listens on it. It persists the block in
`.env.worktree` and never reassigns it. Maestro keeps the persistence, the
file name and the "skip a block that is claimed or in use" rule. It replaces
"lowest free" with "start at a hash of the branch", so a branch lands on the
same block regardless of creation order.

## Config

Two new optional top-level keys in `.maestro/config.yml`:

```yaml
services:            # service name -> the main checkout's default port
  web: 3000
  api: 4000
  postgres: 5432
ports:               # optional; these are the defaults
  range: [20000, 29999]
  block: 10
```

- `services` defaults to `{}`. A name matches `^[a-z][a-z0-9_-]*$`. A port is
  an integer in 1–65535.
- `ports.range` is `[lo, hi]` with `1024 <= lo < hi <= 65535`. `ports.block`
  is a positive integer, and `hi - lo + 1` must be a multiple of it.
- There can be no more `services` than `block`.
- A service's env var is its name upper-cased, with `-` turned into `_` and
  `_PORT` appended: `web` becomes `WEB_PORT` and `my-api` becomes
  `MY_API_PORT`. Two names that map to the same var are a config error.

The default range sits above common dev defaults and below the Linux
ephemeral range (32768+). It holds 1000 blocks of 10.

## Assignment

New module `src/ports/` with `assignPorts(ctx, { path, branch, services })`.

**The main checkout** gets the configured defaults: `{ web: 3000, ... }`.
Nothing is stored for it. Asking for a service that is not in `services`
throws `UsageError("service <name> has no default port; add it to services in .maestro/config.yml")`.
It still writes `.env.worktree`, so services read their ports the same way
everywhere.

**A linked worktree** (branch `B`):

1. Requested services are the configured ones in config order, followed by any
   extra names given in the call, without duplicates.
2. If the store already holds rows for `B`, the block is fixed: block start =
   `lo + floor((anyPort - lo) / block) * block`. Services that already have a
   port keep it. Each new service takes the lowest unused offset in the block
   whose port the `PortProbe` reports free. If none is left, throw
   `UsageError("port block for <B> is full (<block> ports)")`.
3. Otherwise, `blockCount = (hi - lo + 1) / block`, and the first candidate is
   `i0 = sha256(B) as a big-endian uint32 mod blockCount`. Try `i0, i0+1, …`,
   wrapping, and take the first block where:
   - no port in the block is held in the store by another branch, and
   - every port the services will take is free according to the `PortProbe`.

   Offsets go in order: requested service *k* takes offset *k*. If no block
   qualifies, throw `UsageError("no free port block in <lo>-<hi>")`.
4. Insert the rows inside `store.tx`. `port` is `UNIQUE`, so when another
   process wins a race for the same port, the insert fails. Assignment then
   re-reads the store and retries, up to 3 times.

A branch that already holds a block keeps it, even if the config's range or
block size changes later. Ports change only when the rows are released.

**`PortProbe`** is `{ isFree(port: number): Promise<boolean> }`. The real one
binds `127.0.0.1:port` with `node:net`, closes it, and reports `false` on
`EADDRINUSE` or `EACCES`. `Ctx` gains an optional `ports?: PortProbe`. When it
is unset, the real probe is used, so existing `Ctx` builders and test fixtures
need no change. Tests always pass a fake.

The store lives in the main checkout's `.maestro/maestro.db`, so it knows
every worktree of this repo. Clashes with other repos, or with anything else
on the machine, are caught only by the probe, as in Shin.

## Recording

**Store.** A new migration appended to `src/store/migrations.ts`:

```sql
CREATE TABLE port_assignments (
  branch      TEXT NOT NULL,
  service     TEXT NOT NULL,
  port        INTEGER NOT NULL UNIQUE,
  assigned_at INTEGER NOT NULL,
  PRIMARY KEY (branch, service)
);
```

`Store` gains a `ports` facet:
- `list(branch?)` returns `{branch, service, port}[]`;
- `insert(rows)`;
- `release(branch)`.

**`.env.worktree`.** Written at the checkout root after every assignment, and
always holding the full set of ports the branch has:

```
# Generated by maestro ports. Do not edit; run `maestro ports` to change it.
WEB_PORT=20140
API_PORT=20141
```

It is written with mode 0644 and replaced atomically: written to a temp file,
then renamed.

**Ignoring it.** On the first write, assignment appends `.env.worktree` to
`<git-common-dir>/info/exclude` if it is not already listed. That ignores the
file in every worktree without editing the project's `.gitignore`.

## Surfaces

**MCP tool `ports`.**
- Input: `{ services?: string[], branch?: string }`.
- Without `branch`, it acts on the checkout containing the MCP server's cwd,
  using that checkout's current branch. `createServer` gains the cwd as an
  argument.
- With `branch`, the worktree is `namedWorktreePath(main, branch)` and must
  exist, unless `branch` is the main checkout's branch.
- Returns `{ branch, path, ports: { web: 20140, ... }, env_file }`.

**CLI.** `maestro ports [service…] [--branch B] [--env]`:
- default output: the same JSON as the MCP tool;
- `--env`: `export WEB_PORT=20140` lines.

**Worktree creation.**
- `create_worktree` and `start_work` (MCP), and `maestro start` (CLI), take an
  optional `services: string[]`. On the CLI that is `--service NAME`,
  repeatable.
- Right after `git worktree add` and linking, `createWorktree` calls
  `assignPorts` with the configured services plus the given ones.
- If assignment fails, the worktree stays and the error is returned.
- The result gains `ports: Record<string, number>`.
- When there are no configured or given services, the result also gains
  `hint: "No ports assigned. If this worktree runs services, call ports(...) with them."`

**The controller.**
- `start_work` passes the port env vars in `startController`'s `env`.
- The fallback command sources the env file first:
  `cd <path> && set -a && . ./.env.worktree && set +a && claude "$(cat <prompt>)"`.
  The source step is left out when no ports were assigned.

**Removal.**
- `removeNamedWorktree` doesn't count `.env.worktree` as an uncommitted change.
  It is filtered out of the dirty list the same way valid links are.
- After a successful `git worktree remove`, it calls `store.ports.release(branch)`.
- If the same branch is recreated, it hashes to the same block again, if that
  block is still free.

## Skills

**New `plugin/skills/ports/SKILL.md`.** Use it before starting a dev server, a
database or any other listening service in a worktree:
- call the `maestro` MCP `ports` tool, or `maestro ports`, with the services
  needed;
- read ports from the returned JSON, `.env.worktree` or the `<NAME>_PORT` env
  vars;
- never use a hard-coded default port in a linked worktree.

**`plugin/skills/configure/SKILL.md`** grows two steps:
1. **Services.** Ask which services the project runs and their default ports,
   prefilled from the existing `services` key. Write the `services` map to
   committed `config.yml` with a targeted edit, as with the other keys. Leave
   `ports` alone unless the user asks for a different range.
2. **AGENTS.md rule.** In the main checkout's AGENTS.md (or CLAUDE.md if there
   is no AGENTS.md), add or replace a section headed `## Dynamic ports`:

   > Each git worktree gets its own ports for this project's services. In a
   > worktree, start services only on their assigned ports: read
   > `<NAME>_PORT` from the environment or `.env.worktree` at the worktree
   > root. Never hard-code a default port. If a service has no assigned port,
   > get one with the `maestro` MCP `ports` tool or `maestro ports <service>`
   > before starting it.

   The section is replaced if it exists, never duplicated, and never
   committed.

The skill's opening line, which today says it configures only `multiplexer`
and `issue_tracker`, grows to include `services` and the AGENTS.md rule.

## Errors

All of these are `UsageError`s, so the MCP tools return them as tool errors
and the CLI exits with the usage code:
- an invalid service name;
- an unknown service in the main checkout;
- a full block;
- no free block in the range;
- an unknown `--branch` worktree.

A config that breaks the rules above is a `ConfigError` at load.

## Testing

All tests use temp git repos and temp stores, as the existing worktree tests
do, and a fake `PortProbe`. No test binds a service port. The real probe's own
test asks the OS for a free port (listen on port 0), then checks that the
probe reports it free and reports it in use while a test server holds it.

- **Hashing.** The same branch gives the same block across runs and stores.
  Different branches spread across blocks.
- **Collisions.** A block held by another branch is skipped, and so is one
  where the probe reports a port busy. The search wraps from the last block to
  the first. A fully taken range throws.
- **Stability.**
  - A second call returns the same ports.
  - Adding a service fills the lowest free offset.
  - A full block throws.
  - Changing the config range doesn't move an existing branch.
- **Race.** When a pre-inserted conflicting row makes the first insert fail,
  the retry picks the next block.
- **Main checkout.** It gets the defaults, an unknown service throws, and
  nothing is stored.
- **Env file.** Its contents and header are as specified. The exclude entry is
  added once.
- **Creation.**
  - `create_worktree` returns `ports`, or the `hint` when there are no
    services.
  - `start_work` passes the env vars to `startController`.
  - The fallback command sources the file.
- **Removal.** `.env.worktree` doesn't block removal, and the rows are
  released.
- **Surfaces.** The MCP `ports` tool and the CLI `maestro ports` (JSON and
  `--env`) work, including `--branch`.
- **Config.** Name and var-collision validation, range and block validation,
  and the rule that there are no more services than `block`.

## Out of scope

- Shin's machine-wide registry and Docker port discovery.
- A per-repo base port.
- Reassigning or compacting blocks.
- Exporting a `COMPOSE_PROJECT_NAME`.

## Merge overlap

Parallel branches `feat/bmad-agents` and `feat/issue-management` likely touch:
- `src/mcp/tools.ts`;
- `src/config/schema.ts`;
- `plugin/skills/configure/SKILL.md`;
- `src/store/migrations.ts`, where appended migrations must be ordered at
  merge.

Flag these when merging.
