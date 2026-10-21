## Enter when

`maestro feature stage` says `discover`: the PRD notes are missing. Find `<main>` as the parent of `git rev-parse --path-format=absolute --git-common-dir`. If `<main>/.maestro/runs/ideas/*-<slug>.md` exists, have the notes writer copy its `## Concept (from maestro:idea)` section into the notes file and tell the user the concept came from maestro:idea. If `.maestro/docs/ux/<slug>/ux.md` is `**Status:** Approved`, have the notes writer copy its Flows, Screens and states, and Changes from current app into the notes under `## Design (from maestro:ux-review)`, and skip interviewing on the UX topics it already settles. Interview only for items under its `**Open:**` line and uncovered checklist items: problem, users, outcomes, constraints and non-goals. Ask one AskUserQuestion at a time.

## Dispatch

Use `explorer` for codebase facts and `analyst` for research if those roles are configured; omit `tier`. Brief each with the PRD folder `.maestro/docs/prd/`, the idea and any upstream docs with commits, and `mode: discover`. Have a docs-capable role write `<date>-<slug>.notes.md` with the answers. The controller does not write it.

## Check

Run `maestro feature stage` again; it should advance to `draft` when notes exist.

## Gate

AskUserQuestion: “Do these notes capture the problem and constraints?” Options: “Yes, draft the PRD (Recommended)”; “Revise the notes”.

## On changes

Resume the notes writer with the user's exact feedback, then repeat this gate.

## Exit

No `maestro feature approve` applies to notes. Continue to `stages/p2-draft.md` after the notes and user answer are ready.
