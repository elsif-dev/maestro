**Status:** Draft
**Feature:** F5 Green merge against expected trees (#244)
**Covers:** S13, S14 (qa-plan.md @3280cac)

# Manual sign-off procedure for S13 and S14

This document records the steps a human sign-off session follows before the
batch-enabled release. It does not execute S13 or S14 itself, and it does not
change `qa-plan.md` or `ux.md`, which remain the approved source of the
scenario text.

## S14 — UX frame review

Prerequisite: Task 10's fixture helper, `test/helpers/f5-signoff-fixtures.ts`,
which seeds a throwaway local queue store with each approved UX frame. Its
`SignoffFrame` values are `"green-progress"`, `"batch-merged"`,
`"external-main-move"`, `"member-bounced"`, `"tree-mismatch"`, and
`"non-green-bisect"`. Each corresponds to a mockup under `mockups/` with the
same name and a `.txt` extension.

Entry ids and the batch id in the fixtures are illustrative. The fixture uses
entry ids 1–4 and batch id 1; mockups show entry ids 9101–9104 and batch
`batch-204`. Signers compare SHAs, tree ids, PR numbers, states, and reason text
exactly, not entry or batch ids.

1. Run `node test/helpers/f5-signoff-render.ts [frame]` from the repository
   root; omit `frame` to render all six, or name one of the six
   `SignoffFrame` values to render just that fixture. This uses the fixture's
   temporary store because the `maestro` CLI reads the project store. The
   helper prints rendered status text, the `queueStatus` JSON, and the
   `queueWait` JSON for each selected frame.
2. Compare each result with its matching `mockups/<frame>.txt`: FIFO order,
   state, merge SHA, activity, incident copy, full ids, and wait outcome.
   Record pass/fail for the frame and note any differing field.
   The current `queueStatus`/`renderQueueStatus` API does not expose a driver
   phase, so the `non-green-bisect` text currently renders `driver: running`
   instead of the mockup's `driver: running (bisect)`; record that difference
   for the sign-off owner.
3. S14 passes only if all six frames pass. Any failure blocks the
   batch-enabled release until the mismatch is fixed and the frame is
   re-run.

No live service, GitHub call, model CLI, or cmux session is used for S14 —
everything runs against the local throwaway store and F13's fake fixtures.

## S13 — Disposable-PR required-check compatibility proof

This proves whether the repository's actual branch-protection and
required-check rules accept a pre-stacked member head whose tree matches the
expected local prefix tree but whose commit ancestry does not include the
exact remote merge commit GitHub created for an earlier member. This is the
architectural assumption documented in architecture.md's "Pre-stack member
heads so their CI waits overlap" decision, and F5 owns validating it before
the batch-enabled release gate may be turned on.

**No PR is created before the user gives explicit confirmation.** The
sign-off session must stop and get that confirmation before running any step
that creates a disposable branch or PR, even though all PRs created in this
procedure are disposable and deleted afterward.

Procedure:

1. Stop and get explicit user confirmation before proceeding. Do not create
   any branch or PR before this confirmation.
2. Create one disposable branch and PR against the target repository, and
   merge it through the normal merge path. Record the resulting commit SHA.
3. Create a second disposable branch whose tree is the local prefix tree
   that already includes the first merge's changes (i.e., it has the
   expected content) but whose history does not contain the first PR's
   exact remote merge commit SHA from step 2 — construct it the way the
   production head-push path would (rebuilding the stack locally from the
   pre-merge parent, not by fetching and fast-forwarding onto the merged
   commit).
4. Open a PR for the second branch and observe whether the repository's
   required-check and branch-protection rules accept it as mergeable:
   whether checks run and whether the merge button (or equivalent API call)
   is blocked on ancestry grounds despite matching content.
5. Capture as evidence: both PR URLs/numbers, both commit SHAs (the first
   merge's remote SHA and the second branch's head SHA), the exact
   repository protection rule(s) in effect (e.g. required status checks,
   "require branches to be up to date before merging"), and the observed
   merge/block outcome with any error message the host returned.
6. Delete every disposable branch and PR created in steps 2–4, regardless
   of outcome.

**Outcome:**

- If the host's rules accepted the pre-stacked head despite the ancestry
  mismatch (tree match sufficient), S13 passes and batching may proceed as
  designed, pending the rest of the release checklist.
- If the host's rules require the later head to contain that exact remote
  commit (positive ancestry requirement), S13 fails as designed. Batching
  must **not** be enabled. The schedule goes back to the architect for a
  redesign and a new replay; this is not a workaround to patch around —
  do not attempt to bypass the gate or otherwise force the proof to pass.
