# Plan: Opt-in workflow.auto_approve for plan gates

**Status:** Approved
**Feature:** F1 Opt-in workflow.auto_approve for plan gates (#262)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F1-opt-in-workflow-auto-approve-for-plan/architecture.md@99f1534
**UX:** none — the feature folder has no ux.md. Architecture **User-visible:** no. F1 stores and documents the opt-in list. It changes no gate, prompt, command, or screen, so there is no sign-off sheet.
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F1-opt-in-workflow-auto-approve-for-plan/qa-plan.md@d8fc85c

## Global constraints

- Work test first. Task 1 writes the failing tests for S1–S8 before any production or docs change. Tasks 2 and 3 leave those assertions as written. Preserve the approved PRD, architecture, and QA plan. Do not edit `architecture.md`, `qa-plan.md`, or `.maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md`. The PRD Issue cell for F1 stays empty; recording #262 there is outside this slice.
- Follow AGENTS.md. Node `>=24.16`, ESM, erasable TypeScript only: no `enum`, no `namespace`, no parameter properties. Relative imports end in `.ts`. No new runtime or dev dependency. Runtime dependencies stay `yaml`, `zod`, and `@modelcontextprotocol/server`. Dev dependencies stay `typescript` and `@types/node`. No native modules. No new `process.env` read. This slice adds no package and no module.
- Do not add `auto_approve` to this repo's `.maestro/config.yml`. That file sets `workflow: {test_command: npm run test:quiet}` and omits the key. Omitting it is the opt-out, and the field default supplies `[]`. Do not edit `src/feature/approve.ts`, `deriveStage`, `plugin/skills/feature-start/`, `agents/reviewer.md`, or `src/store/`. F2, F4, and F12 read the loaded list later. This slice does not approve a gate.
- Tests use disposable repositories from `test/config/helpers.ts`. `BASE` omits `workflow`. `repoWith` writes a temporary committed `config.yml` and an optional `config.local.yml`. `tempDir` removes those repositories on process exit. No seed script, fixture file, account, service, port, flag, stub, or `.maestro/signoff/*.local.json`. The QA setup command is the existing `npm ci`. Do not add another setup command. Nothing here opens a database.
- Run tests with `npm run test:file -- <files>` (never bare `node --test`). Tests never call a model CLI, GitHub, cmux, or herdr. Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`. After wave 2, the full suite `npm run test:quiet` must pass once. The controller has that run by a `qa` run before the PR, under a CPU lease.
- `Tier: pool` means omit a tier override so configured routing balances runtimes. Tasks in one wave are independent and have disjoint Files lists. The controller reviews each diff with `git diff` and the reviewer role before commit. Every commit message ends with the `Co-Authored-By` and `Claude-Session` trailer in the Commits section of AGENTS.md. Copy those two lines from AGENTS.md at commit time.
- This repo's `docs_paths` is `docs/**` (`.maestro/config.yml`). `tech-writer` access is `docs`, so that role writes `docs/setup.md` and does not write `src/` or `test/`. `dev` writes the tests and `src/config/schema.ts`.

## Waves

Wave 1 is Task 1 alone. It updates `test/config/workflow.test.ts` and adds `test/docs/workflow-auto-approve.test.ts`. Those tests fail because `auto_approve` is not a workflow field yet and `docs/setup.md` does not document it. Wave 2 is Task 2 and Task 3 in parallel. Task 2 edits only `src/config/schema.ts`. Task 3 edits only `docs/setup.md`. Dependencies, rather than the wave number alone, determine readiness. No setup-asset task: the QA plan's fixtures are the temp repos above.

### Task 1. Write failing auto-approve tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/config/workflow.test.ts, test/docs/workflow-auto-approve.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8

Write S1–S6 and S8 in `test/config/workflow.test.ts`, and S7 in the new `test/docs/workflow-auto-approve.test.ts`. Do not add or edit production code, `docs/setup.md`, `package.json`, or `.maestro/config.yml`. Do not value-import `AUTO_APPROVE_STAGES`. That export does not exist yet, and a value import would fail the module load and hide the assertion inventory. `loadConfig` and `ConfigError` are already imported by the workflow tests. Keep the existing test names. Add new tests named `F1 S<n> …`.

**S1, the two existing full-object deepEquals.** In "workflow defaults test_command", expect `{ test_command: "npm test", lease_hook: "deny", auto_approve: [] }`. In "local workflow overrides one key and keeps the other", expect `{ test_command: "npm run check", signoff_url: "https://example.test", lease_hook: "deny", auto_approve: [] }`. Add `F1 S1 omitted auto_approve and an explicit empty list load []`. A `workflow` object that sets `test_command` and omits `auto_approve` loads `auto_approve` deep-equal to `[]`. `workflow: {auto_approve: []}` loads `[]`. Each call uses its own `repoWith` repo. These three results are distinct arrays (see S8).

**S2, subsets, order, and de-dupe.** `F1 S2 each allowed subset loads in the order written`. These inputs load as exactly these arrays: `[hld]` → `["hld"]`, `[qa-plan]` → `["qa-plan"]`, `[plan]` → `["plan"]`, `[hld, qa-plan]` → `["hld", "qa-plan"]`, `[qa-plan, plan]` → `["qa-plan", "plan"]`, `[hld, qa-plan, plan]` → `["hld", "qa-plan", "plan"]`, `[plan, hld]` → `["plan", "hld"]`. `F1 S2 a repeated legal name is stored once at its first position`: `[hld, hld, plan]` loads `["hld", "plan"]`, and `[plan, hld, hld]` loads `["plan", "hld"]`. Do not sort. Do not accept `HLD` or ` hld` as `hld`.

**S3, rejected names and file attribution.** `F1 S3 each rejected name fails and names the entry`. For each of `ux`, `signoff`, `merge`, `prd`, and `idea`, a committed list of that one name throws `ConfigError`. The message contains `config.yml: workflow.auto_approve[0]:` and `"<name>" is not an auto-approvable stage (hld, qa-plan, plan)`, with the raw element inside the quotes. The same shape for `"HLD"`, `" hld"`, and `""`. One committed list `[ux, signoff]` yields one message per index, `[0]` quoting `ux` and `[1]` quoting `signoff`, both with the parenthetical `hld, qa-plan, plan`. The same one-name `ux` list written only in `config.local.yml` (committed `BASE` has no `workflow`) is attributed to `config.local.yml`, not `config.yml`.

**S4, non-array and non-string.** `F1 S4 a scalar or null auto_approve must be an array`. Committed `auto_approve: hld` and committed `auto_approve: null` each fail with `config.yml: workflow.auto_approve: must be array`. `F1 S4 a non-string entry fails at its index`. `auto_approve: [1]` fails with `config.yml: workflow.auto_approve[0]: must be string`. A list `[1, ux]` reports the string-type error at `[0]` and does not also report the named-stage sentence for `ux`. Zod does not run the array refine when an element is not a string.

**S5, local replacement.** `F1 S5 local auto_approve replaces the committed list`. Committed `[plan, qa-plan]` plus local `[hld]` loads `["hld"]`. Local `[]` over a committed `[hld, qa-plan, plan]` loads `[]`. A local `workflow` that sets only `test_command` keeps a committed `[hld]`. The same local `test_command` overlay keeps a committed `lease_hook: grant` (the existing spread must not reset it to `deny`) and keeps that committed `[hld]`. Committed `[ux]` plus a local `workflow` that omits `auto_approve` throws, and the message starts with `config.yml:`.

**S6, dependencies.** `F1 S6 package.json keeps the current runtime dependency set`. Read `package.json` from the repo root via `import.meta.url`. Assert `Object.keys(dependencies).sort()` deep-equals `["@modelcontextprotocol/server", "yaml", "zod"]`. Do not assert versions. This assertion passes today. Leave it as a regression lock. Do not import `zod` from the test.

**S8, independent defaults.** `F1 S8 parses that omit workflow do not share an auto_approve array`. Call `loadConfig(repoWith(BASE))` twice. The two `auto_approve` arrays are not the same reference, and both deep-equal `[]`. Push `"hld"` onto the first. The second stays `[]`, and a third parse of an omitted `workflow` still deep-equals `[]`.

**S7, in `test/docs/workflow-auto-approve.test.ts`.** Follow `test/docs/bypass-guidance.test.ts`: read `docs/setup.md` with `readFileSync` and `import.meta.url`. `F1 S7 docs/setup.md documents workflow.auto_approve` asserts the file contains the workflow sample line `auto_approve: [hld, qa-plan, plan]` and the comment `the default is []`, and contains this paragraph verbatim, backticks included:

`workflow.auto_approve` lists the plan gates a critic may approve. The only legal names are `hld`, `qa-plan`, and `plan`. Omit the key, or set `[]`, and no stage is opted in; that empty list is the default. The sample above opts in all three. Any other name, including `ux`, `signoff`, `merge`, `prd`, and `idea`, fails config load, and the error names that entry. A repeated legal name is stored once, in the order first written. `auto_approve` in `.maestro/config.local.yml` replaces the committed list and does not append. Loading this list does not change approval or the feature-start prompts; later slices read the loaded value.

Also assert the sample still contains `lease_hook: deny`. Do not import application source.

Run `npm run test:file -- test/config/workflow.test.ts test/docs/workflow-auto-approve.test.ts`. Record the inventory. Expected red: the two updated deepEquals lack `auto_approve`; subset, de-dupe, rejection, type, local-replacement, and independent-default tests fail because the key is unknown or the named-stage wording is absent; S7 fails because the paragraph is absent. Expected green: the existing `lease_hook`, unknown-key, and signoff-URL tests, and the S6 dependency-key assertion. Do not change production code to turn the red tests green. `npm run typecheck` may fail on `workflow.auto_approve` until Task 2. Do not cast the field away. Task 1's gate is `test:file`, not typecheck.

### Task 2. Add auto_approve on the workflow schema

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/config/schema.ts
**Covers:** S1, S2, S3, S4, S5, S6, S8

Edit only `src/config/schema.ts`. Do not edit tests, `docs/setup.md`, `src/config/load.ts`, `src/config/merge.ts`, or `.maestro/config.yml`. `loadConfig` already validates with `ConfigSchema` and `LocalConfigSchema`, attributes a `workflow` key to the file that set it, and merges the raw local object. `mergeConfig` already shallow-spreads `local.workflow`. Those behaviors are what S3 and S5 assert. Merging the parsed local object would write `auto_approve: []` and `lease_hook: "deny"` whenever a local workflow set some other key. Do not do that.

Export the allow-list. No `enum`. No `z.enum`.

```ts
export const AUTO_APPROVE_STAGES = ["hld", "qa-plan", "plan"] as const;
export type AutoApproveStage = (typeof AUTO_APPROVE_STAGES)[number];
```

Add the field on the strict `Workflow` object, with the refine on the array. An object-level `superRefine` makes `Workflow.partial()` throw in Zod 4, and `LocalConfigSchema` calls `Workflow.partial()`.

```ts
auto_approve: z.array(z.string()).default([]).superRefine((names, ctx) => {
  names.forEach((name, index) => {
    if (!AUTO_APPROVE_STAGES.includes(name as AutoApproveStage)) {
      ctx.addIssue({
        code: "custom",
        path: [index],
        message: `"${name}" is not an auto-approvable stage (${AUTO_APPROVE_STAGES.join(", ")})`,
      });
    }
  });
}).transform((names) => {
  const seen = new Set<string>();
  const out: AutoApproveStage[] = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name as AutoApproveStage);
  }
  return out;
})
```

Compare with strict equality. Do not trim and do not case-fold. The issue path is the index only. `formatIssues` already prints `workflow.auto_approve[<index>]`. Report every unknown string. The transform runs only after the refine passes, keeps the first occurrence of each legal name, and does not sort. The `as AutoApproveStage` narrowing is valid only because the refine already rejected every other string. A failed refine throws `ConfigError` and does not return a de-duped array.

`Config.workflow` gains `auto_approve: AutoApproveStage[]`. The property is always present. Replace the object default with a zero-arg function so each parse that omits `workflow` gets a new array:

```ts
workflow: Workflow.default(() => ({ test_command: "npm test", lease_hook: "deny", auto_approve: [] })),
```

Keep the field-level `.default([])`. A present `workflow` that omits the key takes that field default, which is what this repo's config does. A literal `[]` inside `Workflow.default({...})` is shared across parses. Do not use it.

Run `npm run test:file -- test/config/workflow.test.ts test/config/load.test.ts test/config/repo-config.test.ts test/docs/bypass-guidance.test.ts` and `npm run typecheck`. Read the output. S1–S6 and S8 are green when `test/config/workflow.test.ts` passes. `test/docs/workflow-auto-approve.test.ts` stays red until Task 3. Do not edit it here. `repo-config` still only needs `test_command`; this repo's omitted key loads `[]`.

### Task 3. Document auto_approve in setup

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** S7

Edit only `docs/setup.md`. `tech-writer` can write this file: `docs_paths` is `docs/**` and the role's access is `docs`. Do not edit tests or `src/`. Leave Task 1's S7 assertions as written.

In the optional `workflow:` sample (the yaml block that already has `test_command`, `setup_command`, `lease_hook`, and `signoff_url`), add this line after `lease_hook: deny` and leave that deny line in place. `test/docs/bypass-guidance.test.ts` matches `lease_hook: deny`.

```yaml
  auto_approve: [hld, qa-plan, plan]          # example opt-in; the default is []
```

Put this paragraph immediately after that sample's closing fence, before the existing `${NAME}` in `signoff_url` paragraph. A blank line before the paragraph is fine. Do not remove the `${NAME}` paragraph or the built-in `qa` agent paragraph.

`workflow.auto_approve` lists the plan gates a critic may approve. The only legal names are `hld`, `qa-plan`, and `plan`. Omit the key, or set `[]`, and no stage is opted in; that empty list is the default. The sample above opts in all three. Any other name, including `ux`, `signoff`, `merge`, `prd`, and `idea`, fails config load, and the error names that entry. A repeated legal name is stored once, in the order first written. `auto_approve` in `.maestro/config.local.yml` replaces the committed list and does not append. Loading this list does not change approval or the feature-start prompts; later slices read the loaded value.

The example is not a behavior change. Do not say that setting the list approves HLD, QA-plan, or plan. Do not add `auto_approve` to `.maestro/config.yml`.

Run `npm run test:file -- test/docs/workflow-auto-approve.test.ts test/docs/bypass-guidance.test.ts` and read the output. S7 is green when both files pass. No source edit, so no typecheck.
