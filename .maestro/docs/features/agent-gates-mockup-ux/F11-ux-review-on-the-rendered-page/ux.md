# ux-review on the rendered page
**Status:** Approved
**Feature:** F11 ux-review on the rendered page (#272)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2

## Flows

1. **Iterate on a review.** The designer writes `ux.md` and renderable files under `mockups/`. `maestro ux check <slug>` validates the index and reports `settled: draft`; a clean draft exits 0. The served `/ux/<slug>/` page lists the recursive renderable set. For CLI/MCP work, reviewers open `.txt` and `.ansi` command, success, and error frames. F11 uses F9's terminal renderer and F10's renderable/index contract (PRD F9–F11; architecture “Consume F10's shared renderable contract”).
2. **Approve and settle.** The controller prints `<serve-origin>/ux/<slug>/` in its pane, asks “Approve this design?”, and waits for an explicit yes. It then calls `ux_settle`, which commits the Approved index, mockups, and exact-byte manifest. A follow-up `ux_check` must return `settled: settled` and no findings before the controller continues to `/prd` (architecture “Keep approval on the served review page”). “More changes first” returns to design iteration.
3. **Check an approved review.** A matching manifest and renderable set returns `settled: settled`, exit 0. Added, changed, or removed renderable files each produce a path-specific finding, return `settled: changed`, and exit 1. The controller returns to iteration, requests approval again, then re-settles.
4. **Recover legacy or invalid records.** An Approved review without `settled.json` returns `unhashed`; the reviewer must inspect the page and approve a new settlement. A malformed or inconsistent manifest returns `invalid`; repair it, review the rendered page, and settle again. A Draft review ignores any stale manifest and remains `draft`.
5. **Refuse settlement on check failure.** Structural/index findings remain visible in the check result. `ux_settle` refuses to commit until the index and review are valid. F10 owns path validation and the renderable listing; its missing-file, path-escape, and wrong-extension checks name the offending path.
6. **Inspect structured output.** `maestro ux check <slug> --json` and MCP `ux_check` return `{ findings, settled }`. They expose the same settled and changed states as human output; CLI exit status is 0 only for clean draft or settled results.

## Screens and states

- Clean draft human check: `mockups/check-draft.txt`
- Settled human check: `mockups/check-settled.txt`
- Changed human check with added, changed, and removed paths in sorted order: `mockups/check-changed.txt`
- Legacy Approved review with no manifest: `mockups/check-unhashed.txt`
- Invalid manifest check: `mockups/check-invalid.txt`
- Structural/index failure naming its bad reference (context for F10 validation): `mockups/check-index-failure.txt`
- Structured JSON for a settled review: `mockups/check-settled.json.txt`
- Structured JSON for a changed review: `mockups/check-changed.json.txt`
- Successful `maestro ux settle <slug>` commit: `mockups/settle-success.txt`
- `ux_settle` refusal while the check has a structural finding: `mockups/settle-refusal.txt`
- Controller pane approval sequence with printed served URL and explicit ask, then settle and check: `mockups/pane-approval.txt`
- Controller returns to iteration when a later check detects drift: `mockups/pane-drift.txt`
- Served `/ux/<slug>/` index showing exactly the recursive renderable set (.html, .htm, .txt, .ansi) and no CSS asset; included as F10 listing-filter context only: `mockups/review-index.html`

CLI/MCP examples and pane transcripts are representative output, not interactive controls. The served index mockup is the sole HTML screen and exists only to show F10's listing filter. Examples use illustrative paths and commit IDs; architecture determines exact state names and finding strings.

## Accessibility

- State words (`draft`, `settled`, `changed`, `unhashed`, `invalid`) and operation words (`added`, `changed`, `removed`) carry meaning in text. ANSI color and bold in the rendered frames are supplementary and never the sole signal.
- Each drift line includes its operation and full `mockups/<path>`; the sorted list preserves a predictable reading order. The final `settled: <state>` line repeats the aggregate state.
- Exit status is part of the CLI contract: 0 only for no findings with `draft` or `settled`; 1 for findings, `changed`, `unhashed`, or `invalid`. Show the status in examples so scripts and people can distinguish success from refusal.
- JSON output keeps `findings` and `settled` as separate fields. Findings include the offending path and line so callers can navigate to the error.
- The served index uses a heading and nested list with visible file names/extensions. Terminal panels preserve line breaks and can be keyboard focused and scrolled as specified by F9.
- The pane approval asks for a clear yes/no decision outside the mockup page; the page itself does not encode approval as color or an embedded control.

## Assumptions

- Example slug `checkout-review`, filenames, finding paths for the structural case, and commit IDs are illustrative. Architecture defines public state values and exact drift/missing-record messages.
- For the F10 context frame, `mockups/style.css` is present as an asset and omitted from the listing; nested renderable links are listed. The page does not represent F11-specific listing behavior.
- The check examples show findings with `settled: draft` for a structural failure because the review is not Approved; index validation remains independently visible and blocks settlement.
