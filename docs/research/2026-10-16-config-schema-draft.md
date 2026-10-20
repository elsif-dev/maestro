# Maestro config schema: draft

Status: draft for the brainstorm, 2026-10-16. Built from Shin's
`.agents/routing.yml`, `.agents/prices.yml`, `.agents/roles/*.md`,
`agents/routing/{config,ladder,price,tier_fields,validation,probe}.rb`,
`agents/role.rb` and the `2026-10-15-dispatch-setup-design.md` billing record.
Shin has no `routing.local.yml` checked out, so the local example below comes
from the setup spec.

Files:

- `.maestro/config.yml`: committed, in the main checkout. Must be valid on its own.
- `.maestro/config.local.yml`: git-ignored, optional, merged over it.

Worktrees read the main checkout's files (resolved via `git rev-parse
--git-common-dir`), so every worktree routes the same way.

---

## 1. Annotated example `.maestro/config.yml`

```yaml
# Schema version. The loader refuses any other value instead of guessing.
version: 1

# Cost report: "saving vs <reference_tier>" prices each run's tokens at this
# tier's price too. Optional. Without it the saving column is left out.
reference_tier: sonnet

# The ladder, cheapest first. Order is the escalation order: a floor means
# "this index or later", and fallback moves to the next entry.
tiers:
  - name: free-local
    runtime: opencode            # claude | codex | opencode (adapter registry)
    models: [local/qwen3.6-35b-a3b]
    context: 65536               # tokens. A brief estimated over this moves up a rung.
    health: http://127.0.0.1:8080/v1/models   # optional. Any 2xx = reachable.
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}

  - name: free-cloud
    runtime: opencode
    models:                      # tried in order when one is unavailable
      - opencode/big-pickle
      - opencode/nemotron-3-ultra-free
    context: 131072
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}

  - name: luna
    runtime: codex
    models: [gpt-6-luna]
    context: 200000
    # USD per million tokens. cache_write_1h is optional and falls back to
    # cache_write. It only matters for runtimes that report 1h cache writes (Claude).
    price: {input: 0.10, output: 0.50, cache_read: 0.01, cache_write: 0.125}

  - name: sonnet
    runtime: claude
    models: [claude-sonnet-5]
    context: 200000
    price: {input: 2.00, output: 10.00, cache_read: 0.20, cache_write: 2.50, cache_write_1h: 4.00}

  - name: sol
    runtime: codex
    models: [gpt-6-sol]
    context: 200000
    price: {input: 2.00, output: 10.00, cache_read: 0.20, cache_write: 2.50}

  - name: opus
    runtime: claude
    models: [claude-opus-5-5]
    context: 200000
    price: {input: 4.00, output: 20.00, cache_read: 0.20, cache_write: 5.00, cache_write_1h: 8.00}

# Roles, keyed by name ([a-z][a-z0-9-]*). The key is the role name used by
# dispatch, and nothing else names it.
roles:
  architect:
    description: Reviews a design spec before planning; read-only, reports issues.
    access: read                 # read | docs | write. The adapter maps it to sandbox/tool flags.
    floor: sol                   # never runs below this tier, whatever is requested
    default_tier: opus           # used when dispatch names no tier
    prompt_file: .agents/roles/architect.md   # relative to the repo root

  explorer:
    description: Codebase-only research; returns findings, never file dumps.
    access: read
    floor: free-local
    default_tier: free-cloud
    prompt_file: .agents/roles/explorer.md

  product-manager:
    description: Drafts and revises PRDs; edits docs, runs no commands.
    access: docs                 # file edits allowed, no shell
    floor: sonnet
    default_tier: sonnet
    prompt: |
      You are the product manager. You write PRDs under docs/prds/ that say
      what and never how. You edit only the PRD your brief names.

  ruby-writer:
    description: Implements the Ruby files of one plan task.
    access: write
    # No floor and no default_tier: dispatch must name the tier
    # ("--tier is required for ruby-writer").
    grants:
      network: true              # DB-backed tests need the local Postgres
      writable: [.agents]        # extra paths a sandbox keeps read-only (Codex)
    prompt_file: .agents/roles/ruby-writer.md
```

Defaults: `grants` defaults to `{network: false, writable: []}` for every
access level. Nothing gets more than its access level unless the config says
so. There is no `runtimes:` block per role in v1. Nothing in Shin's 18 roles
needs one. Codex's `--enable hooks --dangerously-bypass-hook-trust` applies to
every Codex run, so it is adapter config, not role config (see open questions).

---

## 2. Merge rules for `config.local.yml`

The local file has the same shape. Every key is optional. Rules:

1. **Top-level keys allowed:** `version`, `reference_tier`, `tiers`, `roles`,
   `billing`. Any other key is an error. `version`, if present, must equal the
   committed file's.
2. **`reference_tier`** replaces the committed value.
3. **`tiers`**: a list, applied in order. Each entry matches a committed tier by `name`:
   - **Existing tier:** the fields it names replace the committed ones
     (one level deep: a given `price` or `models` replaces the whole value,
     with no per-key price merge). `name` cannot change. `after`/`before` on an
     existing tier is an error, because tiers do not move.
   - **New tier:** needs `runtime`, `models` and `context`. `after: <tier>`
     or `before: <tier>` places it, using at most one of the two. With neither,
     it is appended as the most expensive rung. `before:` exists for the common
     "my local model is cheapest" case, which `after:` alone cannot express.
   - There is no way to remove a tier. An unusable tier is skipped at dispatch
     by its health or executable probe already.
4. **`roles`**: keyed by name.
   - **Existing role:** named fields replace the committed ones (one level
     deep, so `grants` replaces whole). Setting `prompt` drops a committed
     `prompt_file` and the reverse, so exactly one stays.
   - **New role:** must be complete (a personal role).
5. **`billing`**: per runtime. It is informational: the cost report footer
   prints it, and routing never reads it. The local file is the right home,
   since a plan is one developer's.
   ```yaml
   billing:
     claude: {mode: subscription, plan: Max 20x, fee: 200, as_of: 2026-10-15}
     codex:  {mode: api}
   tiers:   # amortized subscription rates are just price overrides
     - {name: sonnet, price: {input: 0.33, output: 1.63, cache_read: 0.03, cache_write: 0.41}}
     - {name: opus,   price: {input: 0.54, output: 2.72, cache_read: 0.05, cache_write: 0.68}}
     - {name: llama-box, runtime: opencode, models: [local/llama-5-70b], context: 32768,
        before: free-local, price: {input: 0, output: 0, cache_read: 0, cache_write: 0}}
   ```
6. **Validation:** the committed file is validated alone (`maestro check`
   in CI, like Shin's `load_team`). Then the merged result is validated with
   the same rules. Merged-result errors are prefixed `config.local.yml:` when
   the local file introduced the offending value.

Caveat: overriding the reference tier's price to subscription rates makes
"saving vs sonnet" a saving against amortized sonnet, which is what Shin does
today. If list-price savings are wanted, that needs a second price field. Left
out (YAGNI) and flagged.

---

## 3. Validation rules (loader error messages)

Format: `<file>: <path>: <message>`, all errors collected and reported
together, never first-only. `<path>` is like `tiers[2].price` or
`roles.architect.floor`.

File level
1. `.maestro/config.yml is missing; run maestro init`
2. `<file>: not valid YAML: <parser message> (line N)`
3. `<file>: top level must be a mapping`
4. `<file>: version: missing` (committed file only)
5. `<file>: version: unsupported version <v>; this maestro reads 1`
6. `config.local.yml: version: <v> does not match config.yml's <v>`
7. `<file>: unknown key <k>` (at any level, strict objects throughout)

Tiers
8. `tiers: must list at least one tier`
9. `tiers[i].name: missing`, or `must match [a-z][a-z0-9-]*`
10. `tiers[i].name: duplicate tier <name>`
11. `tiers.<t>.runtime: missing`, or `unknown runtime <r>; known: claude, codex, opencode`
12. `tiers.<t>.models: must list at least one model`
13. `tiers.<t>.models: duplicate model <m>`
14. `tiers.<t>.model: not supported; use models: [<m>]`
15. `tiers.<t>.context: missing`, or `must be a positive integer (tokens)`
16. `tiers.<t>.health: must be an http(s) URL`
17. `tiers.<t>.price: must be a mapping of input, output, cache_read, cache_write[, cache_write_1h]` (this also catches Shin's `[in, out]` pair)
18. `tiers.<t>.price: missing key <k>`
19. `tiers.<t>.price.<k>: must be a number >= 0`
20. `config.local.yml: tiers.<t>: after/before can't move a tier config.yml already places; remove it to override fields`
21. `config.local.yml: tiers.<t>: after: unknown tier <x>` (same for `before:`)
22. `config.local.yml: tiers.<t>: give after or before, not both`
23. `config.local.yml: tiers.<t>: a new tier needs runtime, models and context`

Top-level references
24. `reference_tier: unknown tier <t>`
25. `reference_tier: tier <t> has no price`

Roles
26. `roles.<r>: name must match [a-z][a-z0-9-]*`
27. `roles.<r>.description: missing`
28. `roles.<r>.access: missing`, or `unknown access <a>; known: read, docs, write`
29. `roles.<r>: give prompt or prompt_file, not both`
30. `roles.<r>: missing prompt or prompt_file`
31. `roles.<r>.prompt: is empty`
32. `roles.<r>.prompt_file: <path> not found`
33. `roles.<r>.prompt_file: must be relative and inside the repository`
34. `roles.<r>.floor: unknown tier <t>`
35. `roles.<r>.default_tier: unknown tier <t>`
36. `roles.<r>.default_tier: <t> is below its floor <f>`
37. `roles.<r>.grants.network: must be true or false`
38. `roles.<r>.grants.writable[i]: must be a relative path inside the repository` (no absolute paths, no `..`)
39. `roles.<r>.grants.writable: only applies to docs or write access`
40. `roles.<r>.grants: no tier at or above <floor> can honour network with access read` (an adapter capability check: Codex's read-only sandbox has no network)
41. `roles.<r>.default_tier: <t> runs <runtime>, which can't honour this role's grants`

Billing
42. `billing: unknown runtime <r>`
43. `billing.<r>.mode: must be api or subscription`
44. `billing.<r>.fee: must be a number >= 0`

Dispatch-time (not load-time, listed for completeness)
45. `role <r> has no default_tier; pass --tier`
46. `unknown role <r>; known: ...` and `unknown tier <t>; known: ...`
47. A tier that can't honour the role's grants is skipped like an unreachable
    one, with fallback reason `grants`.

---

## 4. Zod sketch (zod 4)

```ts
import { z } from "zod";

const Name = z.string().regex(/^[a-z][a-z0-9-]*$/, "must match [a-z][a-z0-9-]*");
const Rate = z.number().nonnegative("must be a number >= 0");
const RelPath = z.string().refine(
  (p) => !p.startsWith("/") && !p.split(/[\\/]/).includes(".."),
  "must be a relative path inside the repository",
);

export const Runtime = z.enum(["claude", "codex", "opencode"]);
export const Access = z.enum(["read", "docs", "write"]);

export const Price = z.strictObject({
  input: Rate, output: Rate, cache_read: Rate, cache_write: Rate,
  cache_write_1h: Rate.optional(),           // falls back to cache_write
});

const TierBody = {
  runtime: Runtime,
  models: z.array(z.string().min(1)).min(1)
    .refine((m) => new Set(m).size === m.length, "duplicate model"),
  context: z.number().int().positive(),
  health: z.url({ protocol: /^https?$/ }).optional(),
  price: Price.optional(),
};
export const Tier = z.strictObject({ name: Name, ...TierBody });

export const Grants = z.strictObject({
  network: z.boolean().default(false),
  writable: z.array(RelPath).default([]),
});

const RoleBody = {
  description: z.string().min(1),
  access: Access,
  grants: Grants.default({ network: false, writable: [] }),
  floor: Name.optional(),
  default_tier: Name.optional(),
  prompt: z.string().trim().min(1).optional(),
  prompt_file: RelPath.optional(),
};
export const Role = z.strictObject(RoleBody).superRefine((r, ctx) => {
  if (!!r.prompt === !!r.prompt_file)
    ctx.addIssue({ code: "custom", message: r.prompt ? "give prompt or prompt_file, not both" : "missing prompt or prompt_file" });
  if (r.access === "read" && r.grants.writable.length)
    ctx.addIssue({ code: "custom", path: ["grants", "writable"], message: "only applies to docs or write access" });
});

export const Billing = z.record(Runtime, z.strictObject({
  mode: z.enum(["api", "subscription"]),
  plan: z.string().optional(), fee: Rate.optional(), as_of: z.iso.date().optional(),
}));

export const Config = z.strictObject({
  version: z.literal(1),
  reference_tier: Name.optional(),
  tiers: z.array(Tier).min(1),
  roles: z.record(Name, Role).default({}),
  billing: Billing.optional(),
}).superRefine((c, ctx) => {
  const order = new Map<string, number>();
  c.tiers.forEach((t, i) => order.has(t.name)
    ? ctx.addIssue({ code: "custom", path: ["tiers", i, "name"], message: `duplicate tier ${t.name}` })
    : order.set(t.name, i));
  const ref = (path: (string|number)[], t?: string) => {
    if (t && !order.has(t)) ctx.addIssue({ code: "custom", path, message: `unknown tier ${t}` });
  };
  ref(["reference_tier"], c.reference_tier);
  if (c.reference_tier && order.has(c.reference_tier) && !c.tiers[order.get(c.reference_tier)!].price)
    ctx.addIssue({ code: "custom", path: ["reference_tier"], message: `tier ${c.reference_tier} has no price` });
  for (const [name, r] of Object.entries(c.roles)) {
    ref(["roles", name, "floor"], r.floor);
    ref(["roles", name, "default_tier"], r.default_tier);
    if (r.floor && r.default_tier && order.has(r.floor) && order.has(r.default_tier)
        && order.get(r.default_tier)! < order.get(r.floor)!)
      ctx.addIssue({ code: "custom", path: ["roles", name, "default_tier"],
        message: `${r.default_tier} is below its floor ${r.floor}` });
  }
  // prompt_file existence and grant/runtime capability checks (rules 32, 40, 41)
  // run after parse: they need the filesystem and the adapter registry.
});

// Local overlay: same leaves, everything optional, tiers carry placement.
export const LocalTier = z.strictObject({
  name: Name, ...z.object(TierBody).partial().shape,
  after: Name.optional(), before: Name.optional(),
}).refine((t) => !(t.after && t.before), "give after or before, not both");
export const LocalConfig = z.strictObject({
  version: z.literal(1).optional(),
  reference_tier: Name.optional(),
  tiers: z.array(LocalTier).optional(),
  roles: z.record(Name, z.strictObject(RoleBody).partial()).optional(),
  billing: Billing.optional(),
});

export type Config = z.infer<typeof Config>;
// load(): parse(config.yml) -> Config; parse(local) -> LocalConfig;
//         merge(team, local) -> plain object; Config.parse(merged) again;
//         then fs/adapter checks. Map zod issues to "<file>: <path>: <message>".
```

---

## 5. Shin fields dropped or changed

| Shin | Maestro | Why |
|---|---|---|
| `tiers:` as a hash (order = key order) | ordered list with `name` | Order carries meaning; a list states it rather than relying on YAML map order. |
| `model:` singular sugar | `models:` only | One way to say it. Shin folds `model` into `models` anyway. |
| `price: [input, output]` pair | mapping only | The pair charges cache reads at the input rate. Shin's own setup spec found this overstates bills several times. |
| top-level `floors:` / `defaults:` | `roles.<r>.floor` / `default_tier` | Decided: roles live in the config. Removes the "unknown role in floors" error class. |
| role frontmatter `name:` | the `roles` key | No duplication. |
| access implies grants (`write` gets network plus `.agents` writable) | explicit `grants`, default none | `.agents` is Shin's layout. Implicit network breaks "never bypass a sandbox by default". |
| per-access tool lists, sandbox/permission strings in `role.rb` | adapter internals | They are the mapping, not config. |
| `claude_model:` error, `--adopt=roles` reverse mapping | gone | Migration aids for Shin's history. |
| `prices.yml` (`models` list-price table with `as_of`/`source`, `plans`) | not in the schema | Reference data for a setup wizard, not routing. Add with a `maestro setup` later. |
| `billing.<r>.measured`, `rate: none` | dropped; `billing` keeps `mode/plan/fee/as_of` | Setup-tool bookkeeping. Routing never read it. |
| hard-coded "saving vs sonnet" | `reference_tier` | Generic. |

Shin bug found on the way: `Routing::Price::KEYS` excludes `cache_write_1h`,
so `Price.errors` would report "unknown key cache_write_1h" for a price
that `Price.cost` then reads. Maestro makes it a first-class optional key.

## 6. Open questions

1. Runtime-wide adapter settings (Codex `--enable hooks
   --dangerously-bypass-hook-trust`, OpenCode server URL): a top-level
   `runtimes: {codex: {hooks: true}}` block is likely needed, but no
   per-role override is.
2. Does the reference-tier saving use the effective (possibly amortized) price
   or a list price? Today it uses the effective price.
3. Should `context` stay a token count, with the adapter estimating brief
   tokens (Shin compares characters)? This draft says tokens.
4. Roles dir convention: with `prompt_file`, whether to also allow
   `roles_dir:` auto-discovery of `*.md` with frontmatter. This draft says no
   (YAGNI). Shin points `prompt_file` at its existing files.
