# Sign-off: F1 Structured qa verdict
**Feature:** F1 Structured qa verdict (#240)
**Readiness:** Verified
**Readiness note:** all scenarios automated; no services; probe: 

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | Structured totals with zero failures classify as `green`, persist on the batch, and leave the solo entry's state unchanged so the ordinary transition to `reviewing` remains available. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
| S2 | A solo verdict with finite totals, at least one failure, and the matching number of failure names stores `real_red` and bounces with the exact count and names. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
| S3 | Missing or invalid totals, mismatched failure names, and dispatch/lease/sandbox/timeout errors classify as `inconclusive`; a solo entry becomes `failed` with the corresponding `InconclusiveReason`, never `bounced`. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
| S4 | Green, real-red, and inconclusive results on an already-open multi-member batch store the class only; every active member's state, reason, and entry tested tree remain unchanged. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
| S5 | Dirty worktree, non-trivial conflict, reviewer rejection, and merge-gate refusal use ordinary non-QA bounce updates and create/write no QA class; a non-QA failure also writes no class. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
| S6 | Solo QA input is injected through the F13 fake drain and the persisted class is read from the F10 batch column using a project/temp store; tests never access `~/.maestro`. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
| S7 | Lazy creation of a one-member batch is idempotent: repeating the same QA run creates no second batch or compare-and-swap and does not increment inconclusive retries; an update without QA preserves ordinary claim/update behavior. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
| S8 | `merge_queue_update` accepts only the strict structured QA fields, classifies raw input at the boundary, rejects caller-supplied class/prose/result and conflicting state/reason/merge fields atomically, and allows compatible solo state updates. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
| S9 | The CLI `queue update --qa` parses the JSON object, forwards `--session`, and classifies parsed invalid totals as inconclusive; malformed JSON or a non-object value is a usage error with no write, and omitted session still fails closed. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
| S10 | On a multi-member batch, a repeated `qa_run_id` is a no-op; a different run id may replace only an inconclusive verdict and increments the retry count once, while a consumed green or real-red verdict rejects replacement without changing stored data or members. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
| S11 | A green verdict with a compatible `reviewing` transition records the class and requested tested tree; non-qa transitions after it can bounce the entry while preserving the independent green class. | automated | n | Pass |  | all scenarios automated; no services; probe:  |
