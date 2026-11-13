# QA Plan: Opt-in workflow.auto_approve for plan gates
**Status:** Approved
**Feature:** F1 Opt-in workflow.auto_approve for plan gates (#262)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
| --- | --- | --- | --- | --- | --- |
| S1 | Omitted `workflow.auto_approve`, omitted `workflow`, and an explicit empty list each load as `[]`. | AC1 | automated | n | `test/config/workflow.test.ts` — omitted and empty defaults |
| S2 | Every non-empty subset of `hld`, `qa-plan`, and `plan` loads exactly as written and preserves order; repeated legal names are stored once at their first position. | AC2 | automated | n | `test/config/workflow.test.ts` — each allowed subset, order, and de-duplication |
| S3 | Each rejected name (`ux`, `signoff`, `merge`, `prd`, `idea`) fails validation with the entry named; unknown names from committed and local config identify `config.yml` and `config.local.yml` respectively. | AC3 | automated | n | `test/config/workflow.test.ts` — rejected names and per-file error attribution |
| S4 | A scalar or null `auto_approve` fails as a non-array, and an array containing a non-string fails at its indexed entry with a string-type error. | AC3 | automated | n | `test/config/workflow.test.ts` — non-array and non-string input validation |
| S5 | A local `workflow.auto_approve` replaces the committed list, including replacing it with `[]`; omitting the local key preserves the committed list. | AC2 | automated | n | `test/config/workflow.test.ts` — local list replacement and omission |
| S6 | The schema uses the existing Zod dependency, and the runtime dependency set in `package.json` remains unchanged. | AC4 | automated | n | `test/config/workflow.test.ts` — schema loading; `package.json` dependency assertion or review of unchanged dependency manifest |
| S7 | `docs/setup.md` documents `workflow.auto_approve`, all three legal names, the `[]` default, and the `[hld, qa-plan, plan]` example. | AC5 | automated | n | `test/docs/workflow-auto-approve.test.ts` — workflow auto-approve setup documentation |
| S8 | Separate config parses that omit `workflow` receive independent default `auto_approve` arrays. | AC4 | automated | n | `test/config/workflow.test.ts` — independent defaults across parses |

## Risk areas

- A shared default array could leak mutation from one config parse into another; S1 must use independent parses and assert separate arrays.
- Validation must report every disallowed value and attribute errors to the config file that set the value. Local config replacement must not turn into list concatenation or overwrite committed settings when the key is absent.
- De-duplication must preserve first-seen order. Do not sort or silently normalize names such as `HLD` or ` hld`.
- The setting is only an opt-in list in F1. These scenarios verify loaded config and documentation; they do not assert critic behavior or alter the existing human approval gates.

### Seed data and fixtures

Tests use disposable repositories created by `test/config/helpers.ts` (`BASE` omits `workflow`), with temporary committed `config.yml` and optional `config.local.yml`. No external seed data is required. Remove each temporary repository after its test.

### Accounts

None.

### Flags and config

No external flags or services. Tests write only the temporary repository config files described above.

### Services

No service is started; no ports are required.

### Stubs and reset

No stubs are required. The temp repository is the fixture and is removed after each test; test setup can recreate it for a clean run.

### Setup command

`npm ci` (idempotent dependency installation; run from the repository root).
