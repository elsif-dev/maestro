# Batch size and solo fallback build plan

**Status:** Approved
**Feature:** F2 Batch size and solo fallback (#241)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@c28f368
**Architecture:** .maestro/docs/features/merge-queue-batching/F2-batch-size-and-solo-fallback/architecture.md@3dd0bf9
**UX:** none — the feature folder has no ux.md. Architecture **User-visible:** no. The live drain still claims one PR. No sign-off sheet, seed data, accounts, flags, or services.
**QA plan:** .maestro/docs/features/merge-queue-batching/F2-batch-size-and-solo-fallback/qa-plan.md@86bcbbe

## Global constraints

- Work test first. Task 1 writes the automated coverage for S1–S7 before any production change. Task 2 makes the window tests pass by adding `src/queue/window.ts`. Leave Task 1's assertions as written. Preserve the approved PRD, architecture, and QA contracts. Do not edit or stage the local untracked PRD `.maestro/docs/prd/2026-11-13-merge-queue-batching.md`. Do not edit `architecture.md` or `qa-plan.md`.
- Follow AGENTS.md. Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties). Relative imports end in `.ts`. No new runtime or dev dependencies. Runtime dependencies stay `yaml`, `zod`, and `@modelcontextprotocol/server`. Dev dependencies stay `typescript` and `@types/node`. No native modules.
- `process.env` is read only in `src/config/` and `src/runner/` (and the existing out-of-process OpenCode entry point). `src/queue/window.ts` reads no `process.env`, no `Config`, and no store. `BATCH_ENABLED` is the source constant `false` in that module. It is not a config key, not an environment variable, and not a function argument. Tests may read it and assert it is `false`. Tests never assign it, and they never add a setter that could turn it on.
- No migration. Do not edit `src/store/migrations.ts`, `QueueEntry`, `claimNext`, `queueNext`, `src/config/schema.ts`, `plugin/skills/merge-queue/SKILL.md`, or `docs/setup.md`. A stored `batch_size` of 4 or 8 still claims one entry. F3 owns multi-entry membership. F9 owns `eta_fallback_s`. F11 owns the skill text. F14 owns the solo-label docs.
- Tests never call GitHub, a model CLI, or a real cmux or herdr session. Queue tests use the existing in-memory store and fake `gh`. Label tests use `recordingClient` in `test/queue/labels.test.ts`. Config tests use `repoWith` temporary project fixtures. The runner already points `MAESTRO_HOME` at a temp directory. New tests keep that. Never open `~/.maestro/leases.db` or the developer's real home. Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`.
- Run tests with `npm run test:file -- <files>` (never bare `node --test`). Each task runs `npm run test:file -- test/queue/window.test.ts test/queue/ops.test.ts test/queue/labels.test.ts test/config/load.test.ts` and reads the output. That command is the QA plan's setup command. There is no seed script, throwaway account, service, port, or `.maestro/signoff/*.local.json`.
- `Tier: pool` means omit a tier override so configured routing balances runtimes. The controller reviews each diff with the reviewer role before commit. Name every new test `F2 S<n> …`. Do not rename existing tests.

## Waves

Wave 1 is Task 1 alone. It adds regression locks that pass against today's loader, `claimNext`, and label code, and it adds `test/queue/window.test.ts`, which fails to load until `src/queue/window.ts` exists. Wave 2 is Task 2. It adds only that module and turns S1–S7 green without changing the live drain. Dependencies, rather than the wave number alone, determine readiness.

### Task 1. Write automated scenario tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/queue/window.test.ts (new), test/queue/ops.test.ts, test/queue/labels.test.ts, test/config/load.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7

Write the QA plan's coverage in the named files. Do not add `src/queue/window.ts` or any other production file. Only `test/queue/window.test.ts` imports `../../src/queue/window.ts`. The config, ops, and labels tests must not import it, or those files would fail to load for the wrong reason.

Verified in this checkout, so say it in the failure inventory: S1's existing bound tests, S3's new claim test, S4's label-preservation test, and S6's ops drain assertion pass against today's code. They are regression locks. `src/queue/window.ts` does not exist, so `test/queue/window.test.ts` fails to load. That load failure is the expected red result for S2, the window half of S4, S5, the window half of S6, and S7. Do not add a stub module to turn it into assertion failures.

**S1, in the existing `test/config/load.test.ts` cases.** Keep "merge queue config defaults and accepts valid bounds" and "merge queue config rejects invalid values and unknown keys". Do not add a second copy of the bound matrix. On the omitted file, assert `version === 1`, `merge_queue` deep-equal to `{ batch_size: 4, eta_fallback_s: 1080 }`, and `Number.isInteger` for both numbers. On a file that sets `batch_size: 8`, assert `version === 1` as well. Leave the existing accepts for `batch_size` 1 and 8 and `eta_fallback_s` 12, and the existing rejects for `batch_size` 0, 9, and 2.5, `eta_fallback_s` 0 and 1.5, and an unknown `merge_queue` key. `loadConfig` already returns `version: 1` from `src/config/load.ts`, so these assertions pass today. Fixtures stay on `repoWith` temp repos.

**S3 and the ops half of S6, in `test/queue/ops.test.ts`.** Add `F2 S3 one-entry claim at batch size 4 and 8` and `F2 S6 one-entry drain claim` beside the existing queue tests. Do not rewrite those tests. Use `fixture`, `seedPr`, and `seedRunningLock` from this file. Insert two `queued` rows through `mergeQueue.insert`, both with `worktree: f.p.root` so they sit in the lock allowlist, with different PR numbers and increasing `enqueued_at`. `seedPr` both numbers so `mirror` stays on the fake `gh`. Assign `ctx.cfg.merge_queue.batch_size` to 4, call `queueNext` once, and assert the earlier row is `integrating`, the later row is still `queued`, `warnings` is `[]`, and a second `queueNext` returns `entry: null` while the first is active. Repeat on a fresh fixture with `batch_size` 8. `F2 S6` uses one queued row and `batch_size` 8 and asserts that single row is claimed. `claimNext` ignores `batch_size` and returns null while any row is active, so both tests pass today. Do not change `queueNext` or `claimNext`.

**S4 labels, in `test/queue/labels.test.ts`.** Add `F2 S4 mirror and reconcile preserve merge-queue:solo`. Use the string `merge-queue:solo` directly. Do not import the window module. `recordingClient` keeps one label array for every PR number, so each client in this test is given one PR. Start one client with `merge-queue:solo` plus `QUEUED` and `ON_DECK`, call `mirror` for `integrating`, and assert no `ensureLabel`, `addLabels`, or `removeLabel` argument is `merge-queue:solo` and a following `labels` read still contains it. On a second client, same initial labels, one open entry for that same PR, call `reconcile` and assert the same preservation. On a third client, one labelled PR that is not an open entry, call `reconcile` and assert `removeLabel` is only `merge-queue` and `merge-queue:on-deck` and `labels` still contains `merge-queue:solo`. `definitions` in `src/queue/labels.ts` is only those two names, so this passes today.

**Window file, `test/queue/window.test.ts`.** Import `BATCH_ENABLED`, `SOLO_LABEL`, `computeWindow`, `effectiveWindow`, and `hasSoloLabel` from `../../src/queue/window.ts`. Entries are plain objects, not store rows. Pass only queued-shaped rows. The module does not filter `bounced` or active rows and has no docs, qa-skip, or ride-along parameter. Assert the input array is not mutated and each result is a new array in input order.

- `F2 S2 batch size cap keeps FIFO and does not shrink on repeat`. `computeWindow` for N of 1, 4, and 8. With no solo in the prefix, length is `min(N, queued.length)`. A queue longer than N returns the first N and does not call `isSolo` on anything past N. PR numbers out of numeric order (for example 9, 2, 7) stay in that input order. Call `computeWindow` again with the same arguments, standing in for a red: same members and same length. There is no red-count argument, so the repeat cannot shrink the window and cannot grow it past N. An empty queue returns `[]` and does not call `isSolo`.
- `F2 S4 solo head is a window of one`. `SOLO_LABEL` is `merge-queue:solo`. `hasSoloLabel` is true only for that exact string. `merge-queue`, `merge-queue:on-deck`, a longer name, and `[]` are not solo. A first entry whose `isSolo` is true is the whole window, and `isSolo` is not called on later entries.
- `F2 S5 later solo stops the window`. For N of 4 and of 8, the input batchable, batchable, solo, batchable returns only the two leading entries. `isSolo` is not called on the entry behind the solo. A throwing `isSolo` on an entry the walk inspects rejects, with no partial window and no default of "not solo". A throwing lookup placed past N or behind a solo is not called.
- `F2 S6 effective window stays one while BATCH_ENABLED is false`. Assert `BATCH_ENABLED === false` by reading it. `effectiveWindow` has length 1 for a one-entry queue, a solo head, and a longer non-solo queue at `batchSize` 4 and at 8. An empty queue returns `[]`. A throwing `isSolo` is not called, and the function still returns the head.
- `F2 S7 docs-like entry without solo stays eligible`. An entry whose `branch` or `worktree` looks like docs, with `isSolo` false, is inside a multi-entry window in input order.

Run `npm run test:file -- test/queue/window.test.ts test/queue/ops.test.ts test/queue/labels.test.ts test/config/load.test.ts`. Record the inventory for the controller: config, ops, and labels green, including the new regression locks; `test/queue/window.test.ts` failed to load because `src/queue/window.ts` is missing, covering S2, S4 window, S5, S6 window, and S7.

### Task 2. Add the batch window module

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/window.ts (new)
**Covers:** S1, S2, S3, S4, S5, S6, S7

Add `src/queue/window.ts` and nothing else. No imports, including no type-only import. No `process.env`, no config read, no store, no GitHub call. Do not edit tests, `claimNext`, `queueNext`, migrations, the schema, the skill, or docs. S1, S3, the label half of S4, and the ops half of S6 are already green. They stay green because this task does not change the loader, the drain, or `mirror` and `reconcile`.

Export this surface. `batchSize` is the integer already loaded from `merge_queue.batch_size`. Do not repeat the 1–8 schema check.

```ts
export const SOLO_LABEL = "merge-queue:solo";
export const BATCH_ENABLED = false;

export function hasSoloLabel(labels: readonly string[]): boolean;

export function computeWindow<T>(
  queued: readonly T[],
  batchSize: number,
  isSolo: (entry: T) => boolean,
): readonly T[];

export function effectiveWindow<T>(
  queued: readonly T[],
  batchSize: number,
  isSolo: (entry: T) => boolean,
): readonly T[];
```

`hasSoloLabel` is true only when `labels` contains the exact string `SOLO_LABEL`.

`computeWindow` walks the caller-supplied FIFO prefix and builds a new array. It does not sort, mutate `queued`, read `branch` or `worktree`, or look for a docs marker.

- Stop before considering another entry once the result length has reached `batchSize`. Do not call `isSolo` on those later entries.
- If `isSolo(entry)` is true and the result is still empty, the result is that one entry, then stop.
- If `isSolo(entry)` is true and the result already has members, stop without including that entry and without reading anything after it.
- Otherwise append the entry.

When the prefix has no solo, the length is `min(batchSize, queued.length)`. A solo head yields length 1. Otherwise the length is `min(batchSize, the number of entries before the first solo)`. Nothing after a solo moves into the gap. The function has no verdict, red-count, or history argument. If `isSolo` throws, the exception propagates. There is no partial window and no default of "not solo".

`effectiveWindow`, while `BATCH_ENABLED` is false, returns `queued.slice(0, 1)` and does not call `isSolo` or `computeWindow`. An empty queue returns `[]`. A non-empty queue has length 1 for `batchSize` 4 or 8 and for a solo head. The `true` branch returns `computeWindow(...)`. Leave the constant `false`. Tests cover the enabled math by calling `computeWindow` directly. Do not assign the constant and do not add a test-only switch.

The live drain keeps calling `claimNext` once inside `queueNext`. This module is not called from the drain. A later batch-enabled release is what may pass an injected `isSolo` built from `labels(pr)`. F2 does not add that call.

Run `npm run test:file -- test/queue/window.test.ts test/queue/ops.test.ts test/queue/labels.test.ts test/config/load.test.ts` and read the output. S1–S7 are green when `test/queue/window.test.ts` loads and its assertions pass and the other three files stay green.
