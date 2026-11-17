# Audit on feature stage and status
**Status:** Approved
**Feature:** F6 Audit on feature stage and status (#267)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b

## Flows

### Inspect a feature directly

A person or controller runs `maestro feature stage [REF]` (or calls MCP `feature_stage`). The response retains the existing stage fields and adds `audit` only when at least one reportable F2 round or human verdict exists. The audit identifies the feature, lists gates in `hld`, `qa-plan`, `plan` order, and keeps each gate's rounds in event order. A reader can distinguish approved, blocked, failed, escalated, and human-path evidence without opening the generated Markdown audit. A gate's `path` is repository-relative under the feature folder; `hld` uses `architecture.md`.

If no reportable records exist, the response has no `audit` key and stays byte-for-byte in the current shape. In a non-feature cwd or unresolved ref, the command follows its existing resolution behavior; this surface does not infer a feature from a run or branch label. (PRD F6; Architecture: Add audit to feature stage only when it exists.)

### Inspect runs in status

`maestro status` groups audits by the feature resolved from each returned run's cwd. In unfiltered mode the object gains top-level `audits` only if any feature audit exists. Entries are unique by `feature_key` and follow first-seen run order; non-feature runs add no entry. In filtered mode (`<run>...` or `--active`) the response remains an array and adds `audit` only to the first returned row for each feature. Later rows for that feature are unchanged. No audit means no new key. All existing status fields remain intact. (PRD F6; Architecture: Resolve status audits from each returned run's cwd.)

### Interpret outcomes and recover

The audit is a read-only projection of stored events. A failed round remains `failed` and does not imply approval. A same-runtime mark is explicit boolean evidence, not a color cue. Escalation preserves the author and critic positions, open blocking findings, and strongest objection. A later human verdict takes precedence as the current verdict, while historical rounds remain visible. If status cannot resolve a cwd as a feature, it returns the base row without audit; if optional status enrichment encounters corrupt/unavailable audit storage, it preserves base status. An explicitly requested feature-stage store error remains visible as an error, with no partial verdict. (Architecture: Failure handling.)

## Screens and states

Every frame is a static terminal/JSON view. Paths and values are illustrative. The examples show the F2 event projection fields and the exact existing stage envelope.

| Screen/state | Contents and controls | Mockup |
| --- | --- | --- |
| Feature stage with approved audit | Existing stage response plus one `audit`; an approved round, findings, strongest objection, verdict, and same-runtime mark. | `mockups/feature-approved.html` |
| Feature stage with escalation and same-runtime mark | Historical blocked rounds, explicit `same_runtime: true`, escalation summary, and human-path evidence. | `mockups/feature-escalation.html` |
| Feature stage with failed round | A failed round is not presented as approved; no critic-only evidence is fabricated. | `mockups/feature-failed-round.html` |
| Feature stage with human verdict | The human verdict is current; round history and human path/reason remain readable. | `mockups/feature-human-verdict.html` |
| Feature stage with no records | Existing stage JSON with the `audit` key absent. | `mockups/feature-no-record.html` |
| Status unfiltered | Existing `runs`, `machine`, and `throughput`, plus unique top-level audits for two features. A non-feature run has no audit. | `mockups/status-unfiltered.html` |
| Status filtered | Array response; first feature row carries audit, sibling row does not. | `mockups/status-filtered.html` |

### Example field contract

The example shapes use the architecture's named fields. A gate has `stage`, `path`, ordered `rounds`, optional `escalation`, and current verdict/human-path evidence. A round has `round_number`, `findings`, optional `strongest_objection`, `verdict`, and optional `same_runtime`. Findings retain text plus blocking status and reason. The examples intentionally omit unavailable round evidence for a failed attempt. No empty top-level `audits` or `audit` property is emitted.

## Accessibility

- CLI consumers receive ordinary JSON with stable, explicit keys and nesting. Keep arrays ordered and values as text/booleans rather than color-coded state. Preserve full finding and escalation text so screen-reader output and copied logs contain the explanation.
- MCP agents can inspect the same structured object without parsing terminal prose or generated Markdown. `feature_key`, gate `stage`, `path`, `round_number`, and `verdict` give context at each level.
- Terminal frames use a readable monospace face, wrapping for long paths and findings, strong light/dark contrast, and no horizontal-scroll dependency. Colors do not encode outcome.
- Omitted audit fields mean no reportable audit for that surface; an empty or null audit is not used to imply absence. A failed verdict is stated as `failed`, separate from missing data.
- JSON examples are selectable text, and the mockups are static views rather than interactive controls.

## Assumptions

- Example run IDs, paths, findings, verdict summaries, machine values, and throughput values are illustrative.
- The stage envelope is taken from `StageReport` in `src/feature/stage.ts`.
- A failed round can have an empty `findings` array and omit `strongest_objection` and `same_runtime` when no verdict evidence was recorded.
- Status suppresses audit-enrichment failures as described in the architecture, while an explicit feature-stage storage failure remains an error.

## Field contract

The examples follow the F2 stored event shapes. A finding is `{text, blocking, reason?}`. Escalation uses `{author_position, critic_position, open_blocking_findings: string[], strongest_objection}`. Round `verdict` is `approved`, `blocked`, or `failed`; the stored `approve` outcome maps to `approved`. A failed round includes `failure_reason` and omits `strongest_objection` and `same_runtime`. Gate-level `verdict` is the current derived verdict: the latest human verdict when present, otherwise the latest round verdict, otherwise `escalated` when escalation exists after round three. Optional `human_verdict` is `approved` or `changes-requested`; `human_reason` is the stored reason; `human_path` is boolean `true` when the gate entered that path.

The `feature stage` envelope retains its existing fields in order: `ref`, `track`, `stage`, `docs`, `userVisible`, `openTasks`, `blocking`, `reason`; `audit` is appended last when present. `ref` is the `FeatureRef` object. `docs` contains document state objects with `type`, `path`, `status`, and `changed`.
