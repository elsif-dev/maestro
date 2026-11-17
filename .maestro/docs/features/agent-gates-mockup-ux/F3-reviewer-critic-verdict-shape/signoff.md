# Sign-off: F3 Reviewer critic verdict shape
**Feature:** F3 Reviewer critic verdict shape (#264)
**Readiness:** Verified
**Readiness note:** automated only; no user-facing scenarios; probe: 

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | A listed plan-gate critic is selected only by the anchored opener emitted by the real F2 `brief()` output. Its prompt requires the version 1 findings, recommendation, and nonempty strongest objection contract; a finding is blocking only with one of the four `GATE_BLOCKING_REASONS`, an approval includes an objection, a nit uses `blocking: false`, and critic output has no trailing `verdict:` line. | automated | n | Pass |  |  |
| S2 | An ordinary diff-review brief does not trigger critic mode; existing diff-review instructions and the final `verdict: approve\|changes` line remain explicit. | automated | n | Pass |  |  |
| S3 | Missing strongest objection and missing findings each make the critic response malformed; F2 launches exactly one retry, and a second malformed response records one failed round. | automated | n | Pass |  |  |
| S4 | Fake reviewer verdicts exercise a complete approval, blocking findings for each exported reason, an unblocked nit, and malformed responses; only complete unblocked approval approves, while malformed responses follow the one-retry rule. | automated | n | Pass |  |  |
