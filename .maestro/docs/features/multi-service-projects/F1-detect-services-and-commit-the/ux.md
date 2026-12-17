# Detect services and commit the workspace repo
**Status:** Approved
**Feature:** F1 Detect services and commit the workspace repo (#486)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@f0bb62e

The surface is a terminal, not a web page: `/maestro:configure` (a Claude Code
plugin skill) talks to the user through `AskUserQuestion` dialogs and plain
printed text, backed by `maestro workspace detect|clone|commit` (CLI and the
matching MCP tools). Every mockup below is a plain-text transcript of what
the terminal shows at that point — there is no graphical layout to design,
so the design work here is in the wording, the order of questions, and what
is shown automatically versus what has to be asked.

All mockups use the `makeWorkspaceFixture` shape: workspace `acme-workspace`
with `services/api` and `services/web` already configured, `services/shared`
and `services/worker` not yet configured, a non-git `services/notes`
directory that detection must ignore, and `services/billing` clonable from a
local path. `web` depends on `api` (via an `openapi` field) and on `shared`
(via a `package.json` dependency); `worker` also depends on `shared`.

## Flows

1. **First-time detect, confirm, commit** (`mockups/01-detect-summary.txt`
   → `02-ask-confirm-order.txt` → `03-ask-docs-home.txt` →
   `04-ask-configure-or-exclude.txt` → `05-ask-add-service.txt` →
   `09-commit-success.txt`). The user runs `/maestro:configure` against the
   workspace root. The skill recognizes the workspace shape and immediately
   prints a full detect summary — nothing is asked yet, because nothing
   needs deciding until the user has seen everything detection found:
   every service with its configured/unconfigured state, the skipped
   non-git directory, the proposed order with the actual signal behind
   each dependency edge, and the proposed docs home. Only then does it ask,
   in turn: confirm or edit the order; confirm or edit the docs home;
   for each unconfigured service, configure it now or exclude it (one
   question per service, repeated); and whether to add another service by
   clone URL before finishing. Any clone re-runs detection and loops back
   through the same questions for the new service. Once everything is
   confirmed, the skill assembles the plan and calls `workspace_commit`,
   which prints the summary in `09-commit-success.txt`.
2. **Decline configuring an unconfigured service**
   (`04-ask-configure-or-exclude.txt`). When the user picks "exclude"
   instead of "configure now," that service is left exactly as it is on
   disk — no link file, no entry in `workspace.yml` — and the commit
   summary later names it under "Excluded from this workspace" with the
   reason (declined) and the way back in (configure it, then detect
   again). This is the one place where something the user looked at
   during detection deliberately does **not** show up in the final
   `workspace.yml`, so the success summary has to say so explicitly rather
   than just omitting it silently.
3. **Add a service by clone URL** (`05-ask-add-service.txt`). The question
   this round reaches offers "continue with what's detected" first
   (recommended) and "add one more" second, because most runs don't add a
   service. A URL or local filesystem path both work identically — the
   mockup shows a local path, matching how this is tested — and after the
   clone, detection runs again and the same question is asked again, so
   the user can add several services in a row or stop at any point.
4. **Dependency cycle** (`06-cycle-warning.txt`). If two detected services
   depend on each other, detection still finishes — it never blocks setup
   on an inference problem — but the proposed order visibly calls out
   which two services are in a cycle, states why (naming the actual
   `package.json` fields involved, the same way every other edge is
   explained), and says plainly that editing the order is the only way to
   resolve it, since the proposed order can't put both before each other.
5. **Reject a non-git docs home** (`07-docs-home-rejected.txt`). If the
   user picks a path that is not a git checkout, the dialog explains why
   that specific path was rejected, confirms nothing was written, and asks
   the same question again rather than erroring out of the whole flow.
6. **Re-detect after services change** (`08-redetect-diff.txt`). Running
   `/maestro:configure` again on an already-committed workspace diffs
   against the existing `workspace.yml`: added and removed services are
   each listed separately from the unchanged ones, the unchanged services'
   relative order is stated as preserved (not silently recomputed), and
   `docs_home`/`stack_idle_timeout`/`controller_cap` are shown as carried
   over from the prior commit, still editable.
7. **Non-interactive CLI** (`10-cli-detect-output.txt`). `maestro workspace
   detect` run directly (not through the skill) prints the same facts in
   a flat, scriptable, plain-text report with no questions, and names
   `--json` as the way to get the same `DetectResult` shape a script would
   consume, including that `diff` only appears once a prior
   `workspace.yml` exists to compare against.

## Screens and states

- Detect summary printed before any question is asked: `mockups/01-detect-summary.txt`
- Confirm-or-edit the proposed dependency order: `mockups/02-ask-confirm-order.txt`
- Confirm-or-edit the docs home, default first: `mockups/03-ask-docs-home.txt`
- Configure-or-exclude an unconfigured service, repeated per service: `mockups/04-ask-configure-or-exclude.txt`
- Add another service by clone URL or path, or continue: `mockups/05-ask-add-service.txt`
- Dependency cycle detected and flagged in the proposed order: `mockups/06-cycle-warning.txt`
- Docs home rejected for not being a git checkout, then re-asked: `mockups/07-docs-home-rejected.txt`
- Re-detect diff against an existing workspace.yml, prior order preserved: `mockups/08-redetect-diff.txt`
- Commit success summary: workspace.yml written, commit sha, link files, .gitignore lines, exclusions: `mockups/09-commit-success.txt`
- Plain CLI `maestro workspace detect` output, human and `--json`: `mockups/10-cli-detect-output.txt`

Every screen is a self-contained plain-text transcript; none depends on a
shared stylesheet or a prior screen's state beyond what its own flow
paragraph above names. `02`–`05` chain within the first-time flow; `06`,
`07`, `08`, `09` and `10` are each read on their own as an alternate or
later moment, not a continuation of `01`–`05`'s exact fixture state.

## Accessibility

- Every mockup is plain text (`.txt`): there is no color, icon, or layout
  that carries meaning on its own. Status words like "configured",
  "needs configuration", "ready", and "unconfigured" are always spelled
  out, never implied by color or position alone — this matters doubly
  here because the real surface is a terminal, which may have no color
  support at all or may be read by a screen reader driving a terminal
  emulator.
- Every `AskUserQuestion` dialog states, in its own question line, exactly
  what it is asking about and which items (named by path) are involved —
  "Confirm the dependency order for these 4 services?",
  "services/shared has no .maestro/config.yml yet. Configure it now, or
  exclude it?" — so a user who only hears or reads that one question,
  out of context, still knows what they are deciding and for what.
- The recommended option is always listed first and labeled
  `[recommended]` in text, never only implied by position, so the label
  survives being read aloud or re-flowed.
- Every destructive-feeling or easy-to-misread choice (excluding a
  service, overriding a proposed order, a rejected docs home) explains in
  plain text what happens next and how to undo or retry it — nothing is
  final without that explanation appearing in the same screen.
- The commit summary and the cycle warning both repeat the dependency
  reasoning in full sentences (which file, which field, which other
  service) rather than a terse symbol or arrow, so the reasoning reads
  the same whether scanned visually or read start-to-end by assistive
  technology.

## Assumptions

- The exact `AskUserQuestion` box-drawing presentation in these mockups
  (the `┌─ ─┐` framing) is illustrative of Claude Code's own dialog
  rendering, not something this feature draws itself; the content —
  question wording, option order and labels, and the per-item detail
  under each option — is what this feature is responsible for and what
  these mockups pin down.
- `10-cli-detect-output.txt`'s exact column alignment is illustrative; the
  field names and the human/`--json` distinction are what matters.
- Where a screen needed example absolute paths (`/home/jo/acme-workspace`)
  or a commit sha (`a1b2c3d`), those are illustrative placeholders, not
  prescribed values.
