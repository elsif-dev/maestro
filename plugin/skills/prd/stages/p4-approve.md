## Enter when

The PRD passes review and `maestro feature stage` still says `review` because it is Draft.

## Dispatch

No artifact writer is needed. If the last feedback requires edits, resume `pm` with the PRD path, notes path and their commits, `mode: revise`; omit `tier`.

## Check

Run `maestro feature check <prd-path>` and show the exact PRD at `/docs` before the gate.

## Gate

Call `open_page` with `ref: <prd>, kind: 'prd'` (or `maestro open --ref <prd> --kind prd` if MCP is unavailable) and print the returned URL in the message, then ask.

AskUserQuestion: “Approve this PRD for backlog creation?” Options: “Approve PRD (Recommended)”; “Request changes”.

## On changes

Resume `pm`, return to `stages/p3-review.md`, and repeat the check and gate. Never approve a changed document on an old answer.

## Exit

On explicit approval run `maestro feature approve <prd-path>`. It sets Approved and commits the document. Re-run `maestro feature stage`; continue to `stages/p5-backlog.md` when it says `backlog`.
