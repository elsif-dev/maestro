# Stack recipe detection
**Status:** Approved
**Feature:** F11 Stack recipe detection (#497)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@10796ba
**Architecture:** .maestro/docs/features/multi-service-projects/F11-stack-recipe-detection/architecture.md@3686f71

The surface is the terminal `/maestro:configure` flow: printed detection details followed by `AskUserQuestion` dialogs. Recipe confirmation is step 5, after service inclusion is settled and before adding services or committing. No recipe is written until the final workspace commit.

## Flows

1. **Detect and review proposals** — The existing F1 detect summary adds one recipe line per service with a proposal or confirmed recipe. `api` shows commands, ports, sizing and field-level file provenance; `web` shows fields supplied by multiple files; `worker` shows the preferred source and any note about extra Procfile processes. See `mockups/01-detect-summary.txt`.
2. **Confirm, edit or skip each included service** — After order, docs home and configure-or-exclude decisions, ask once per included configured service that has a proposal. Confirm is first and recommended; edit opens a field-by-field text entry sequence; skip leaves a plain path entry. `mockups/02-service-confirm.txt`, `mockups/03-edit-recipe-validation.txt`, and `mockups/04-skip-plain-entry.txt` show these moments. Unconfigured/excluded services are not asked.
3. **Handle missing or absent data** — A service with no recipe source is named and the flow continues without a dialog (`mockups/05-no-proposal.txt`). If a proposal has no health command, warn at confirmation that F12 cannot report the stack as running without a health check; the user can add one or continue without it (`mockups/06-missing-health.txt`).
4. **Re-detect without replacing confirmed data** — A previously confirmed recipe is shown as carried over; keep-as-is preserves it byte-for-byte even when a fresh proposal differs (`mockups/07-redetect-confirmed.txt`).
5. **Commit and CLI report** — The success summary names services whose recipes were written and services left without recipes (`mockups/08-commit-success.txt`). Direct `maestro workspace detect` reports recipe fields, provenance and carried-over status without asking questions (`mockups/09-cli-detect-output.txt`).

## Screens and states

- Detect summary with proposed recipe fields and per-field provenance: `mockups/01-detect-summary.txt`
- Per-service confirm, edit or skip question: `mockups/02-service-confirm.txt`
- Edit fields and recover from invalid width/port input: `mockups/03-edit-recipe-validation.txt`
- Skip outcome and plain workspace entry: `mockups/04-skip-plain-entry.txt`
- No proposal for `shared`, while other services still detect: `mockups/05-no-proposal.txt`
- Missing health command warning at confirm time: `mockups/06-missing-health.txt`
- Re-detect keeps an already-confirmed recipe unchanged: `mockups/07-redetect-confirmed.txt`
- Commit success identifies recipe-bearing services: `mockups/08-commit-success.txt`
- Non-interactive CLI detect output includes recipes: `mockups/09-cli-detect-output.txt`

## Accessibility

- Keep every frame plain text. Spell out status and source names; never rely on color, icons or alignment alone.
- Each question names the service path and decision. Label the recommended option in text and keep option labels short with an explanatory description.
- Show provenance next to each field (for example, `start — Procfile`) and list every contributing file, so users do not have to infer why a command was proposed.
- In edit prompts, state the expected format and accepted range. On invalid input, identify the field and value, explain the constraint, preserve the other edits and ask for that field again.
- Repeat the missing-health consequence in the confirmation context: without `health`, F12 cannot report `running`. Do not imply that a start command alone means ready.
- For skipped recipes, explicitly state that the service remains included and will be stored as a plain path entry.

## Wording rules

- Use “recipe” for the start/stop/health/ports/width/RSS set; call detected data a “proposal” until the user confirms it.
- Use “already confirmed” for persisted recipes carried over during re-detect; never describe a fresh scan as replacing them.
- Use “health check” in user-facing copy, with the actual `health` command shown as a field.
- Use “skip recipe” rather than “skip service”; skipping leaves workspace membership unchanged.
- Show RSS in MiB and persisted field name only in CLI/plan contexts as `rss_bytes`.

## Assumptions

- The edit sequence uses one short text prompt per field, retaining the current value as the default; the architecture does not prescribe the exact AskUserQuestion/text-input mechanism.
- The mockup's sample edit values and commit hash are illustrative. Port validation is 1–65535; width must be a positive integer. RSS is shown in MiB and must be a positive integer when edited.
- Architecture says `start` is required in persisted recipes but allows a detected proposal without `start`. UX assumes the edit flow requires a valid start before confirm can commit; otherwise the user can skip. The interface for entering a required missing start is covered by the same edit sequence.

## Open questions

- None blocking the flow. The fixed 512 MiB-per-width RSS default and source precedence are architecture decisions and remain visible for user review in the proposal.
