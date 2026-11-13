# Architecture: Opt-in workflow.auto_approve for plan gates
**Status:** Approved
**Feature:** F1 Opt-in workflow.auto_approve for plan gates (#262)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b
**User-visible:** no — F1 only stores and documents the opt-in list. It changes no gate, prompt, command, or screen, so the UX stage and user sign-off do not run.

No `ux.md` exists for this feature. QA scenarios are automated config loads. They need a temp repo from `test/config/helpers.ts` (`BASE` omits `workflow`), a committed `config.yml`, and an optional `config.local.yml`. No account, service, port, flag, stub, or browser is required. Reset is deleting that temp repo. This slice does not change what a person sees at HLD, QA-plan, or plan approval.

Verified in this worktree, against the PRD at `1bb4452`:

- `Config.workflow` (`src/config/schema.ts`) is `{ test_command: string; setup_command?: string; signoff_url?: string; lease_hook: "deny" | "grant" }`. It has no `auto_approve`.
- `Workflow` is the strict object at `src/config/schema.ts` (the `test_command` / `setup_command` / `signoff_url` / `lease_hook` object). `ConfigSchema` defaults a missing `workflow` key with `Workflow.default({ test_command: "npm test", lease_hook: "deny" })`.
- `LocalConfigSchema` uses `Workflow.partial()`. Checked against the installed Zod 4 (`zod` ^4.6.7): `.partial()` throws if it is called on an object schema that itself has a refinement (`.partial() cannot be used on object schemas containing refinements`). A refinement on a field inside the object does not throw.
- `loadConfig` validates local YAML with `LocalConfigSchema`, then merges the raw YAML object (`loc.data`), not the parsed result (`src/config/load.ts`). `mergeConfig` shallow-spreads `local.workflow` onto the committed workflow (`src/config/merge.ts`). Checked against the installed Zod: `Workflow.partial()` fills `lease_hook: "deny"` when the local key is absent. Merging that parsed object would replace a committed `lease_hook: grant`. Merging the raw object keeps `grant`.
- `formatIssues` (`src/config/schema.ts`) renders a numeric path segment as `[n]`, and `ConfigError` surfaces `file: path: message`. A custom issue at `["workflow", "auto_approve", 0]` becomes `config.yml: workflow.auto_approve[0]: <message>`. An `invalid_type` whose Zod message starts with `Invalid input` becomes `must be <expected>`. A missing key becomes `missing`.
- Checked against the installed Zod: a literal array nested inside an object `.default({...})` is the same array for every parse that omits `workflow`. Mutating it changes the next parse. A zero-arg default function returns a new array each parse. A field-level `.default([])`, used when `workflow` is present and omits the key, returns a new array each parse.
- Checked against the installed Zod: an array `superRefine` runs only after every element has passed `z.string()`. One non-string element reports only `must be string` at that index. When every element is a string, every unknown index is reported.
- `src/feature/approve.ts` stamps Approved after `feature check`. It does not read workflow config. `plugin/skills/feature-start/stages/f3-hld.md`, `f4-qa-plan.md`, and `f5-plan.md` still ask the person. This repo's `.maestro/config.yml` sets `workflow: {test_command: npm run test:quiet}` and has no `auto_approve`.
- The approved PRD's Sub-features table leaves F1's Issue cell empty. This run's feature ref is issue #262.

F2, F4, and F12 are specified in that same PRD. They are not implemented here. F2's `feature approve` keeps today's path when the stage is absent from the list, and requires a verdict when the stage is present. F4's three stage prompts submit the document to F2 only when that stage is listed, and leave idea, PRD, sign-off, and merge prompts unchanged. F12 treats a stage as listed when it appears in the loaded list, and F12 owns the opt-in moment (the commit that first lists the stage, or the uncommitted load that first lists it).

## Decisions

### Export the allow-list and refine the array field

Export this from `src/config/schema.ts`:

```ts
export const AUTO_APPROVE_STAGES = ["hld", "qa-plan", "plan"] as const;
export type AutoApproveStage = (typeof AUTO_APPROVE_STAGES)[number];
```

Add the field on the strict `Workflow` object, not a second schema and not a check after `loadConfig` returns:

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
})
```

The issue path is the index only. Zod prefixes `workflow` and `auto_approve`. `formatIssues` then prints `workflow.auto_approve[<index>]`. Example: `config.yml: workflow.auto_approve[0]: "ux" is not an auto-approvable stage (hld, qa-plan, plan)`. The same line with `config.local.yml` is the local-file form. Report every unknown string in the list. Do not stop at the first one.

`Config.workflow` gains `auto_approve: AutoApproveStage[]`. The property is always present. `loadConfig` already assigns `workflow: final.workflow`, so the Zod output of this field must already be `AutoApproveStage[]`. The de-dupe transform below is what narrows `string[]` to that type. No other module reads the list in this slice.

`Workflow.default` must produce `{ test_command: "npm test", lease_hook: "deny", auto_approve: [] }`. Use a zero-arg function so the array is new on every parse that omits `workflow`:

```ts
workflow: Workflow.default(() => ({ test_command: "npm test", lease_hook: "deny", auto_approve: [] })),
```

Keep the field-level `.default([])` as well. This repo's `.maestro/config.yml` has a `workflow` key and omits `auto_approve`, so it takes the field default, not the object default. Do not add `auto_approve` to that file. Omitting it is the opt-out.

No new runtime dependency. The implementation stays erasable TypeScript: a const array and a type alias, with no `enum`.

Rejected: `z.enum(AUTO_APPROVE_STAGES)`. Its invalid-value text is not `"ux" is not an auto-approvable stage (hld, qa-plan, plan)`, and the chosen approach is the exported const plus a refine on `z.array(z.string())`. Also rejected: `superRefine` on the `Workflow` object. Zod 4 then throws when `LocalConfigSchema` calls `Workflow.partial()`. Also rejected: a literal `auto_approve: []` inside `Workflow.default({...})`. That array is shared across parses that omit `workflow`.

### Accept a repeated legal name and store it once

A repeated legal name is not a rejected entry. The PRD requires a failure only when the list names something other than `hld`, `qa-plan`, and `plan`. After the refine succeeds, transform the array: walk it in order, keep the first occurrence of each name, and drop the rest. `["plan", "hld", "hld"]` loads as `["plan", "hld"]`. `["hld"]` stays `["hld"]`. The result is `AutoApproveStage[]` with no duplicates.

F2, F4, and F12 only ask whether a stage is listed. Membership of `["hld", "hld"]` is the same as membership of `["hld"]`. De-dupe once here so those readers do not de-dupe again. Keep first-seen order so a test can deep-equal the loaded array and a maintainer sees the order they wrote. Do not sort.

The transform runs only after the refine passes. It does not re-validate names. The `as AutoApproveStage` narrowing is valid only because the refine already rejected every other string.

Rejected: failing the load with `duplicate auto-approve stage "hld"` at `workflow.auto_approve[<index>]`. That matches the duplicate-tier and duplicate-model errors, but those keys identify a tier or a model, where a repeat is ambiguous. A repeated stage name does not opt in a second gate. A config outage for that repetition is not required by the PRD.

### Match the three names exactly

Compare each element to `AUTO_APPROVE_STAGES` with strict equality. Do not trim and do not case-fold. `"HLD"`, `" hld"`, and `""` fail, and the message quotes the raw element. `qa-plan` is the only legal spelling of that stage. `ux`, `signoff`, `merge`, `prd`, and `idea` fail the same way. A non-array (`auto_approve: hld`, or `null`) is `workflow.auto_approve: must be array`. A non-string element is `workflow.auto_approve[<index>]: must be string`.

Rejected: trimming or accepting `HLD`. The legal names are the stage ids the prompts and `feature stage` already use. A silent rewrite would make the loaded list differ from the file without an error.

### Let a local list replace the committed list

`mergeConfig` already replaces one workflow key at a time by object spread. When the raw local YAML has `workflow.auto_approve`, that array replaces the committed array. It does not append. A local `[]` clears a committed list. A local `[hld]` leaves only `hld` even if the committed file listed `plan` and `qa-plan`. When the local `workflow` object omits `auto_approve`, the committed list remains, including a committed `[]` or a committed omission that has already defaulted to `[]`.

This holds because merge reads the raw local object. `Workflow.partial()` may fill defaults on its parsed result, and `loadConfig` discards that result. Do not merge `shape.data`. Doing so would write `auto_approve: []` for any local `workflow` that omitted the key, and would also write `lease_hook: "deny"` over a committed `grant`.

`attribute` already maps a `workflow.<key>` issue to `config.local.yml` when the raw local workflow object has that key, and to `config.yml` otherwise. An unknown name in the local file fails `LocalConfigSchema` before merge, so the file in the error is `config.local.yml`. An unknown name that survives from the committed file, because local YAML did not set the key, is reported as `config.yml` on the second validate.

Rejected: concatenating the two lists, and rejected a deep merge of array elements. The local file is an overlay for the machine. The maintainer who sets the key locally is choosing the whole set.

### Leave every gate on today's path

F1 does not edit `src/feature/approve.ts`, `deriveStage`, the feature-start stage prompts, `agents/reviewer.md`, or the store. After this slice, `feature approve` still checks the document, stamps Approved, and commits. The HLD, QA-plan, and plan prompts still ask the person. Setting `auto_approve` to `[hld, qa-plan, plan]` loads that array and changes nothing else.

F2 reads `config.workflow.auto_approve` to decide whether approval of `architecture.md`, `qa-plan.md`, or `plan.md` needs a verdict. F4 reads it to decide whether `f3-hld.md`, `f4-qa-plan.md`, and `f5-plan.md` submit that document to F2. F12 reads it to decide whether a stage is listed. All three use `includes` against the loaded `AutoApproveStage[]` and import `AUTO_APPROVE_STAGES` if they need the legal set. They do not parse YAML and they do not copy the three strings into a second array. Order is not an input to those decisions. F1 does not record F12's opt-in moment.

Rejected: branching `feature approve` or the prompts in this slice. Those are F2 and F4. A half-implemented critic path here would approve, or ask, without the verdict record.

## Reuse

- `Workflow`, `ConfigSchema`, `LocalConfigSchema`, `formatIssues`, `renderPath`, and `ConfigError` in `src/config/schema.ts`. The new field is one more key on the object those already parse.
- `loadConfig` and `attribute` in `src/config/load.ts`. A workflow key is already attributed to the file that set it. No new attribution rule.
- `mergeConfig`'s shallow workflow spread in `src/config/merge.ts`. Replacement of the array is the spread this function already does for `lease_hook` and `test_command`.
- `docs/setup.md`'s optional `workflow:` block (the yaml sample near the `test_command` / `lease_hook` / `signoff_url` keys) and the tests in `test/config/workflow.test.ts`.

No new module. Nothing in `src/feature/`, `src/store/`, or `plugin/skills/` applies to this slice. There is no migration.

## Interfaces

`AUTO_APPROVE_STAGES` and `AutoApproveStage` are the allow-list. `Config.workflow.auto_approve` is the loaded value: always an array, possibly empty, unique, first-seen order, elements only from the allow-list.

Invariants:

- Omitted `workflow`, omitted `auto_approve`, and `auto_approve: []` all load `[]`.
- A subset loads as exactly those stages, in the order written, after de-dupe.
- A name outside the three never appears in the loaded array. The load throws `ConfigError` first.
- The loaded array has no duplicate elements.
- Two parses that omit `workflow` do not share one `auto_approve` array.
- No stage id outside `hld`, `qa-plan`, and `plan` is legal. Idea, PRD, UX, sign-off, and merge stay human gates.
- This slice adds no `process.env` read and no package.

`docs/setup.md` keeps the existing workflow sample and adds the key, the three names, the empty default, and an opt-in example. Additive text, immediately with that sample:

```yaml
  auto_approve: [hld, qa-plan, plan]          # example opt-in; the default is []
```

Paragraph directly under the sample:

`workflow.auto_approve` lists the plan gates a critic may approve. The only legal names are `hld`, `qa-plan`, and `plan`. Omit the key, or set `[]`, and no stage is opted in; that empty list is the default. The sample above opts in all three. Any other name, including `ux`, `signoff`, `merge`, `prd`, and `idea`, fails config load, and the error names that entry. A repeated legal name is stored once, in the order first written. `auto_approve` in `.maestro/config.local.yml` replaces the committed list and does not append. Loading this list does not change approval or the feature-start prompts; later slices read the loaded value.

Leave the `lease_hook: deny` line in place. `test/docs/bypass-guidance.test.ts` asserts that line.

Tests to add or update, in `test/config/workflow.test.ts` unless noted:

- The two full-object `deepEqual`s (omitted workflow, and a local `test_command` override that keeps `signoff_url`) include `auto_approve: []` beside `lease_hook: "deny"`.
- `auto_approve: [hld]`, `[qa-plan]`, `[plan]`, and `[hld, qa-plan, plan]` load those arrays. `[plan, hld]` stays `["plan", "hld"]`.
- `[hld, hld, plan]` loads `["hld", "plan"]`.
- `ux`, `signoff`, `merge`, `prd`, and `idea` each fail. One list of several unknown strings yields one message per index, naming the entry, with the parenthetical `hld, qa-plan, plan`. The file is `config.yml` or `config.local.yml` matching which file set the key.
- A bare string `auto_approve: hld` fails with `workflow.auto_approve: must be array`.
- Committed `[plan, qa-plan]` plus local `[hld]` loads `["hld"]`. Local `[]` loads `[]`. Local workflow that sets only `test_command` keeps the committed list.
- Committed `[ux]` plus a local workflow that omits `auto_approve` fails, and the message starts with `config.yml:`.

`test/configure/check.test.ts` builds a fixture `as unknown as Config` and does not deep-equal `workflow`. The cast stays valid without `auto_approve`. Add `auto_approve: []` there only if a new assertion reads the field. `test/lease/bypass-hook.test.ts` returns partial workflow fakes to the hook; this slice does not read the list from the hook, so those fakes stay as they are. `test/config/repo-config.test.ts` asserts `test_command` only; this repo's config still omits the key and loads `[]`.

`npm run test:file -- test/config/workflow.test.ts test/config/load.test.ts test/config/repo-config.test.ts test/docs/bypass-guidance.test.ts` is the targeted check. No test calls a model CLI.

## Data flow

1. `loadConfig` reads `.maestro/config.yml` from the worktree checkout when that file exists, otherwise from the main checkout. YAML becomes a plain object. There is no environment variable for this list.
2. `ConfigSchema` parses it. A missing `workflow` key is replaced by the default function's object, including a new `auto_approve: []`. A present `workflow` that omits the key gets the field default `[]`. A present list is checked element by element, then de-duplicated.
3. If `.maestro/config.local.yml` exists in the main checkout, `LocalConfigSchema` accepts or rejects its shape. On success, `mergeConfig` copies raw local keys over the committed object. A present local `auto_approve` replaces the committed array. The merged object is parsed again with `ConfigSchema`, which is the parse that produces `Config`.
4. `loadConfig` returns that `Config`. `workflow.auto_approve` is the array from step 2 or 3. No file, table, or cache stores it. The next load reads YAML again.
5. F2, F4, and F12, when they exist, call `loadConfig` (or receive the `Config` it returned) and test `auto_approve.includes("hld" | "qa-plan" | "plan")`. They do not read `config.yml` themselves.

A hand edit of the stage document, a controller restart, and `feature approve` do not consult the list in this slice. Restart safety of a verdict is F2's. The opt-in moment is F12's.

## Failure handling

- Unknown strings: `ConfigError` with one message per index. The document is not approved and no gate changes, because nothing in this slice reads the list. Fix the YAML and load again.
- Duplicates of a legal name: load succeeds with the first occurrence kept. This is not a failure.
- Non-array, `null`, or a non-string element: `ConfigError` via the existing `invalid_type` wording (`must be array`, `must be string`, or `missing`). The named-stage sentence is for strings. A non-string element means this parse does not also emit named-stage messages for the other elements; Zod does not run the array refine in that case.
- Local file invalid: the error names `config.local.yml` and the committed file is left as it is. Load throws before a merged config is returned.
- Committed file invalid, local file does not set the key: the error names `config.yml`.
- Local file sets a valid list over an invalid committed list: the merged config loads. The committed file is still wrong for a checkout that has no local overlay. That is the same overlay rule as `test_command`.
- Zod's parsed local object is not an input to merge. Using it would clear `auto_approve` and reset `lease_hook` whenever a local workflow set some other key.

`ConfigError` already joins messages with newlines. Callers that catch it today do not need a new error type.

## Risks

- **The list is inert until F2, F4, and F12.** A project that sets `[hld, qa-plan, plan]` as soon as F1 ships still stops for a person at those gates. `docs/setup.md` says so. The risk is a maintainer reading the example as a behavior change. The example comment and the paragraph state that the default is `[]` and that loading the list does not change approval.
- **Shared default array.** A literal `[]` inside `Workflow.default({...})` is reused. The default function is the mitigation. A test that omits `workflow`, pushes into the loaded array, and parses again should still see `[]`.
- **Parsed local object.** Merging `shape.data` instead of `loc.data` would treat every local workflow override as an opt-out and could force `lease_hook` back to `deny`. The regression is a committed `lease_hook: grant` plus a local file that sets only `test_command`: the load must stay `grant`, and a committed `auto_approve: [hld]` must stay `[hld]`.
- **Object-level refine.** Putting `superRefine` on `Workflow` breaks config load at schema init, including configs that never set `auto_approve`, because `Workflow.partial()` throws. The refine stays on the array.
- **Second copy of the names.** A reader that hard-codes the three strings can drift from `AUTO_APPROVE_STAGES`. The exported const is the list the error text joins, so the message and the type stay aligned.
- **Case and spacing.** `HLD` and `qa-plan ` fail closed. That is louder than a silent accept, and it will surprise someone who capitalizes the name. The setup paragraph lists the exact spellings.
- **Issue cell.** The PRD table does not yet record #262. This document uses the feature ref from this run. Filling the PRD cell is outside F1.
