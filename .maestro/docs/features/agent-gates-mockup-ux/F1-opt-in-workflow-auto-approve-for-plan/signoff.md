# Sign-off: F1 Opt-in `workflow.auto_approve` for plan gates
**Feature:** F1 Opt-in `workflow.auto_approve` for plan gates
**Readiness:** Unverified

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | Omitted `workflow.auto_approve`, omitted `workflow`, and an explicit empty list each load as `[]`. | automated | n | Pass |  |  |
| S2 | Every non-empty subset of `hld`, `qa-plan`, and `plan` loads exactly as written and preserves order; repeated legal names are stored once at their first position. | automated | n | Pass |  |  |
| S3 | Each rejected name (`ux`, `signoff`, `merge`, `prd`, `idea`) fails validation with the entry named; unknown names from committed and local config identify `config.yml` and `config.local.yml` respectively. | automated | n | Pass |  |  |
| S4 | A scalar or null `auto_approve` fails as a non-array, and an array containing a non-string fails at its indexed entry with a string-type error. | automated | n | Pass |  |  |
| S5 | A local `workflow.auto_approve` replaces the committed list, including replacing it with `[]`; omitting the local key preserves the committed list. | automated | n | Pass |  |  |
| S6 | The schema uses the existing Zod dependency, and the runtime dependency set in `package.json` remains unchanged. | automated | n | Pass |  |  |
| S7 | `docs/setup.md` documents `workflow.auto_approve`, all three legal names, the `[]` default, and the `[hld, qa-plan, plan]` example. | automated | n | Pass |  |  |
| S8 | Separate config parses that omit `workflow` receive independent default `auto_approve` arrays. | automated | n | Pass |  |  |
