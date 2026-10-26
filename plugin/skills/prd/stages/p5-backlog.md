## Enter when

`maestro feature stage` says `backlog`: the approved PRD has Sub-features with empty Issue cells. This stage requires issue management. If the configured tracker is `none`, stop and tell the user issues need a tracker.

## Dispatch

The controller writes the proposal: it first runs `maestro issue search` for duplicates, then writes a concrete batch to `<main>/.maestro/runs/issues/<prd>-<n>.proposal.md`. Include epics, one feature per F-section with its section and `PRD: <path>@<sha> F<n>` marker, supporting tasks, and proposed parent and blocked-by links. Do not create issues yet. `triager` is not used to draft this batch because it files directly and would bypass the Gate.

## Check

Before the Gate, show the complete proposal and compute its sha256. After approved filing, have a docs-capable role write the refs into the PRD Issue column, run `maestro feature check <prd-path>`, and re-run `maestro feature stage` to confirm `merge`.

## Gate

Call `open_page` with `path:` the proposal file written above (or `maestro open <path>` if MCP is unavailable) and print the returned URL in the message, then ask.

AskUserQuestion: “Approve this exact issue batch?” Options: “Approve batch (Recommended)”; “Revise batch”. Save the answer and proposal sha256 in `approval-<n>.md` beside the proposal before filing, including for the manual fallback.

## On changes

Revise the proposal with user feedback and require a fresh sha256 and Gate answer. If the PRD itself changes, return it to Draft and re-approve before filing.

## Exit

Only after approval and a matching proposal sha256, file the approved batch. Use `maestro issue create` with `--parent` and `--blocked-by` where known, then `maestro issue link` for remaining relationships. If a `triager` role is configured, dispatch it with `triage <epic-ref>` for each new epic to audit the tree; it repairs links and never closes issues. Review its report before continuing. Write refs into the PRD Issue column through a docs-capable role. Run `maestro feature approve <prd-path>` after that change, whether or not the edit is committed yet, to re-record approval for the current content, then proceed to `stages/p6-merge.md`.
