# Sign-off: F2 Batch size and solo fallback
**Feature:** F2 Batch size and solo fallback (#241)
**Readiness:** Verified
**Readiness note:** All F2 scenarios S1–S7 are automated and passed. Full suite: 2,671 passed, 0 failed. QA setup command: 116 passed, 0 failed. No user-facing scenarios.; probe: 

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | Omitted `merge_queue` loads integer defaults 4 and 1080; valid bounds load; invalid `batch_size` and `eta_fallback_s` fail; version remains 1. | automated | n | Pass |  | All F2 scenarios S1–S7 are automated and passed. Full suite: 2,671 passed, 0 failed. QA setup command: 116 passed, 0 failed. No user-facing scenarios.; probe:  |
| S2 | `computeWindow` preserves FIFO and returns `min(N, queued count)` for N=1, 4, and 8; it never grows past N or shrinks on a repeated same-input call standing in for a red result. | automated | n | Pass |  | All F2 scenarios S1–S7 are automated and passed. Full suite: 2,671 passed, 0 failed. QA setup command: 116 passed, 0 failed. No user-facing scenarios.; probe:  |
| S3 | With batch size 4 or 8 and two allowed queued PRs, `queueNext` claims exactly one; the other remains queued, and another call returns null while the first is active. | automated | n | Pass |  | All F2 scenarios S1–S7 are automated and passed. Full suite: 2,671 passed, 0 failed. QA setup command: 116 passed, 0 failed. No user-facing scenarios.; probe:  |
| S4 | A solo head yields a one-entry window; `mirror` and `reconcile` preserve `merge-queue:solo` and only manage the two queue labels. | automated | n | Pass |  | All F2 scenarios S1–S7 are automated and passed. Full suite: 2,671 passed, 0 failed. QA setup command: 116 passed, 0 failed. No user-facing scenarios.; probe:  |
| S5 | A solo entry after two batchable entries closes the window; later entries are not pulled forward. | automated | n | Pass |  | All F2 scenarios S1–S7 are automated and passed. Full suite: 2,671 passed, 0 failed. QA setup command: 116 passed, 0 failed. No user-facing scenarios.; probe:  |
| S6 | `effectiveWindow` stays at one for depth 1, a solo head, and this build with `BATCH_ENABLED` false; existing claim behavior remains one-entry. | automated | n | Pass |  | All F2 scenarios S1–S7 are automated and passed. Full suite: 2,671 passed, 0 failed. QA setup command: 116 passed, 0 failed. No user-facing scenarios.; probe:  |
| S7 | A docs-looking entry without the solo label remains eligible for a multi-entry window; no docs skip or ride-along is introduced. | automated | n | Pass |  | All F2 scenarios S1–S7 are automated and passed. Full suite: 2,671 passed, 0 failed. QA setup command: 116 passed, 0 failed. No user-facing scenarios.; probe:  |
