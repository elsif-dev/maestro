# Agent-approved plan gates and rendered-mockup UX
**Status:** Approved
**Amended (2026-11-13):** Review revision. Wait recording, same-runtime marking, hybrid mockups, an already-open human ask, the durable verdict record, rendered-page UX approval, and the post-escalation human decision are requirements. They are not open questions.

## Problem

Every feature stops for a person at UX, the high-level design (HLD), the QA plan, the implementation plan, sign-off, and merge. The approved concept says the person usually accepts the recommended HLD, QA plan, and implementation plan after a quick skim, that controllers sit idle at those gates, and that the coordinator spends its time relaying them. Those are claims in the approved concept. The 2026-11-13 interview settled the open product choices. It supplied no gate telemetry, issue evidence, or measured wait times, so this PRD does not treat those claims as measured rates.

The codebase matches the wait. `deriveStage` in `src/feature/stage.ts` advances only when each document is Approved and unchanged since its approval commit. `approve` in `src/feature/approve.ts` checks document shape, stamps Approved, and commits. It does not check a reviewer verdict. The feature-start prompts ask the person: `plugin/skills/feature-start/stages/f3-hld.md` and `f4-qa-plan.md` ask for approval, and `f5-plan.md` asks “Any changes before the reviewed plan is approved?”. That plan prompt calls the ask a feedback check, not a required approval gate. UX approval commits `ux.md` only, so a mockup can change afterwards while the stage still looks approved. `open_page` with `kind: 'ux'` resolves a UX slug to `/ux/<slug>/` (`src/serve/doc-url.ts`) and does not return a feature mockup URL. `maestro serve` lists HTML files on the feature mockup index and rejects `.txt` and `.ansi` (`src/serve/server.ts`). `src/serve/markdown.ts` renders fenced code as ordinary code blocks.

The question this PRD answers: can an opted-in project let a reviewer critic approve the HLD, QA plan, and implementation plan, with a durable verdict `feature approve` can check and a readable audit, and can UX approval happen on a rendered mockup page, while sign-off and merge stay with the person.

Constraints from `AGENTS.md` and the notes: source stays erasable TypeScript; runtime dependencies stay limited to `yaml`, `zod`, and `@modelcontextprotocol/server`; no native modules; environment reads stay in `src/config/` and `src/runner/` (plus the documented OpenCode plugin exception); store migrations in `src/store/migrations.ts` stay append-only. The setting is opt-in per project. The authoritative gate record is the durable verdict record in F2. The stage document shows the readable audit. The high-level design chooses whether that record is a file or a store table. A store table is an append-only migration. Either form survives a controller restart.

## Who it serves

- **People coordinating many feature runs** (for example the maestro and sagaly-ex coordinators) need their attention on the rendered UX, the sign-off, and the merge, plus a short escalation summary when a critic cannot finish a plan gate.
- **Feature authors and controllers** need a listed plan gate to resolve without waiting on a person, a verdict the approve command can check, and a concrete strongest objection so an approval is a review.
- **Reviewer agents** need the verdict shape, blocking rules, a three-round cap, and the existing preference for another runtime.
- **People reviewing UX**, and the **UI, CLI, and MCP authors** who produce the mockups and frames, need to judge rendered screens and command output, including error states, on one page.
- **Maintainers and teams with work in flight** need the setting off until a project opts in, an already-open ask to finish with the person, and a predictable switch at the next gate.

## Outcomes

**Amended (2026-11-13):** Outcome 2 is owned by F5. Outcome 3 includes a feature that has both a UI and a CLI or MCP surface.

1. On a project that sets `workflow.auto_approve` to `hld`, `qa-plan`, and `plan`, a user-visible feature asks the person at three gates: the rendered UX, sign-off, and merge. The HLD, QA plan, and implementation plan ask the person only after three critic rounds fail to approve, or when that stage is left on the human path. The concept’s “about 6 to 3” counts today’s UX, HLD, QA plan, plan feedback ask, sign-off, and merge. That count is the concept’s claim, not a measured baseline. The plan stage’s current ask is a feedback ask (`f5-plan.md`), not a required approval gate. Removing that feedback ask is part of the claim’s six, and it is not the same change as removing a required approval gate.
2. A plan gate the critic approves opens no question to the person, so the controller is not idle waiting on them at that gate. F5 records the wait from ready to the approval commit, split by critic-approved, escalated, and human-path. Ready is the gate-start event, or, for a pre-opt-in ask, the earliest ready commit before opt-in. No wait baseline was supplied. The split is the measurement. A lower idle time is the aim, and it is not claimed until the split exists.
3. The person approves UX from the rendered page the controller opens. A UI feature has HTML mockups. A CLI or MCP feature has terminal frames, error states included. A feature with both surfaces has both, on that same page. The index `ux.md` is not the artifact they judge.
4. The audit makes these counts possible for opted-in gates: critic approvals, escalations, rounds that failed, findings marked blocking, and verdicts marked same runtime. Whether a blocking finding was later confirmed, and whether a defect escaped the critic, is a later judgement. This PRD sets no numeric bar for that judgement.

## Sub-features

**Amended (2026-11-13):** F2 is split into the round engine (F2) and the reviewer verdict shape (F3). Wait recording is F5. Audit consumers are F6, F7, and F8. Feature UX and `/maestro:ux-review` are F10 and F11. In-flight plan gates (F12) do not depend on the UX slices.

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Opt-in `workflow.auto_approve` for plan gates | Gate config | Maintainers | — | #262 |
| F2 | Verdict record and round engine | Critic gates | Feature authors and controllers | F1 | #263 |
| F3 | Reviewer critic verdict shape | Critic gates | Reviewer agents | F2 | #264 |
| F4 | Feature-start prompts for the critic gates | Critic gates | Feature authors and controllers | F1, F2, F3 | #265 |
| F5 | Plan-gate wait recording | Measurement | Coordinating users; feature authors and controllers | F2, F4, F12 | #266 |
| F6 | Audit on feature stage and status | Audit | Coordinating users; feature authors and controllers | F2 | #267 |
| F7 | Audit in session wrapup | Audit | Coordinating users; feature authors and controllers | F2 | #268 |
| F8 | Agent-approved gates section on the PR | Audit | Coordinating users; feature authors and controllers | F2 | #269 |
| F9 | ANSI terminal panels in `maestro serve` | Rendered UX | CLI and MCP feature authors; people reviewing UX | — | #270 |
| F10 | Feature UX approval on the rendered page | Rendered UX | UI, CLI, and MCP feature authors; people reviewing UX | F9 | #271 |
| F11 | ux-review on the rendered page | Rendered UX | People reviewing UX; UI, CLI, and MCP feature authors | F9 | #272 |
| F12 | In-flight plan gates switch at the next gate | Adoption | Teams with work in flight; feature authors and controllers | F1, F2, F4 | #273 |
| F13 | In-flight UX keeps the path it started | Adoption | Teams with work in flight | F10 | #274 |

### F1. Opt-in `workflow.auto_approve` for plan gates

As a maintainer, I want one project setting that names which plan gates a critic may approve, documented where operators already look, so the project opts in and UX, sign-off, merge, the idea, and the PRD stay with the person.

- Given a project config omits `workflow.auto_approve`, or sets it to an empty list, When the config loads, Then no stage is opted in and gate behavior is unchanged.
- Given `workflow.auto_approve` lists any subset of `hld`, `qa-plan`, and `plan`, When the config loads, Then exactly those stages are opted in, and the loaded value is what F2, F4, and F12 read.
- Given the list names anything else, including `ux`, `signoff`, `merge`, `prd`, or `idea`, When the config loads, Then validation fails and the error names the rejected entry.
- Given the key is added on the `Workflow` object in `src/config/schema.ts`, When config is parsed, Then it uses the existing zod schema and adds no runtime dependency.
- Given this slice ships, When a maintainer reads `docs/setup.md`, Then it documents the key, the three legal stage names, the empty default, and an example set to `hld`, `qa-plan`, and `plan`.

### F2. Verdict record and round engine

**Amended (2026-11-13):** `feature approve` enforces a durable verdict record. Same-runtime review still runs and is marked. After escalation, a change request stays with the person. The revision hash excludes the marked audit section and the Status line, so writing the audit does not invalidate the verdict.

As a feature controller, I want a listed HLD, QA-plan, or plan gate to approve only when a durable verdict matches the document now on disk, so a restart or a hand-edited stage doc cannot pass the gate.

- Given a stage is absent from `workflow.auto_approve`, When `feature approve` runs on that stage’s document, Then approval stays what `src/feature/approve.ts` does today: a passing check, an Approved stamp, and a commit.
- Given `hld`, `qa-plan`, or `plan` is listed, When the engine starts a critic, Then the critic is the `reviewer` role, tagged `reviews:` against the author run, and placement prefers another runtime the way `src/dispatch/launch.ts` and `src/dispatch/wait.ts` already prefer one.
- Given only the author’s runtime can be selected, When the critic is placed, Then the critic still runs, the verdict record’s same-runtime flag is true, and the readable audit includes the words “same runtime”.
- Given another runtime is selected, When the verdict is stored, Then the same-runtime flag is false.
- Given the critic returns findings, When a finding is marked blocking for correctness, a missing requirement, an untestable plan, or a contradiction with the PRD or the HLD, Then that finding blocks approval. A nit does not block. A finding marked blocking for any other reason does not block.
- Given a critic verdict has no blocking finding and states a strongest objection, When the engine stores it, Then the record can approve. The objection is required on every complete critic verdict.
- Given a round is counted, When the engine stores it, Then a round is one critic verdict on one document revision. The record holds the critic run id, the revision hash, the findings with their blocking flags and reasons, the strongest objection, the same-runtime flag, and the round number. An author revision between rounds appends the previous hash, the new hash, and that the author revised.
- Given a verdict records a revision hash, When the hash is computed, Then it covers the stage document with the marked audit section and the Status line excluded. The audit section is the text between `<!-- maestro:gate-audit:start -->` and `<!-- maestro:gate-audit:end -->`, markers included. **Amended (2026-11-13):** writing or updating that section does not change the hash, and changing the Status line does not change the hash. Any other edit changes the hash and invalidates a verdict hashed from the previous text.
- Given the critic launch fails, the run times out, or the verdict is malformed or incomplete (it does not parse, it omits the strongest objection, it omits findings, or a blocking flag has none of the four reasons), When the engine handles that attempt, Then it retries the launch once. Given the retry returns a complete verdict, When the round is stored, Then that verdict is the round. Given the retry also fails, times out, or is malformed or incomplete, When the round is stored, Then the round counts as failed.
- Given a listed gate has no valid approval yet, When a round finishes, Then the round count increases by one, and a valid approval stops the loop. At most 3 critic rounds run. The count is the stored rounds, so a controller restart continues from the stored count.
- Given 3 critic rounds end without a valid approval, When the cap is reached, Then the gate escalates to the person. The escalation summary includes both sides (the author’s position and the critic’s position), the open blocking findings, and the strongest objection. There is no judge agent.
- Given the person requests changes after that escalation, When the author revises, Then the person decides the revised document. The engine starts no further critic round. The durable record marks the gate as staying on the human path, including across a controller restart, until a human verdict approves it.
- Given a valid critic approval whose revision hash equals the current document’s revision hash, or a human verdict whose hash equals that revision hash and whose gate is escalated, already staying on the human path, or classified by F12 as open before opt-in, When `feature approve` runs, Then it stamps Approved and commits. Stamping Status and writing the audit section leave the revision hash unchanged.
- Given a listed gate has no matching verdict for the current revision hash, When `feature approve` runs, Then it refuses and the document stays unapproved. A hand-edit of the stage-doc prose outside the audit section and the Status line is not a verdict.
- Given a round or a human verdict is stored, When the stage document is written, Then the readable audit is written only inside the marked audit section. The audit shows findings, the strongest objection, the verdict, the same-runtime mark, the round number, author revisions, and the escalation summary when the gate escalated. The sections `feature check` already requires stay in place. The durable record is what `feature approve` reads.
- Given the high-level design picks a store table for the record, When the migration ships, Then it is append-only under `src/store/migrations.ts`. Given it picks a file, When the process restarts, Then the stored rounds and verdicts are still there. This PRD leaves the file-or-table choice to the high-level design.

### F3. Reviewer critic verdict shape

As a reviewer agent on a plan gate, I want instructions that name the verdict I must return, so the engine can tell a complete verdict from a malformed one.

- Given the brief names a listed HLD, QA-plan, or plan gate, When the `reviewer` role runs, Then `agents/reviewer.md` tells it to return findings, a blocking flag and one of the four reasons on each blocking finding, and a strongest objection, including when it approves. A nit is returned with the blocking flag clear.
- Given the brief is an ordinary diff review, When the reviewer runs, Then those critic instructions stay unused and the role’s current review behavior remains.
- Given a critic response omits the strongest objection or the findings, When F2 judges it, Then F2 treats it as a malformed verdict and follows F2’s one retry.
- Given this slice ships, When a test or a fake reviewer runs, Then the fake can return a complete approval, a blocking finding for each of the four reasons, a nit, and a malformed response.

### F4. Feature-start prompts for the critic gates

As a controller following feature-start, I want the HLD, QA-plan, and plan prompts to run F2 when those stages are opted in, and to say what happens when the critic fails, so the skill text does not leave the gate with no next action.

- Given `hld` is opted in, When the controller follows `plugin/skills/feature-start/stages/f3-hld.md`, Then it submits `architecture.md` to the F2 engine and asks the person only for F2’s escalation. Given `hld` is not opted in, When the controller follows that prompt, Then it still asks “Approve this architecture?” with today’s options.
- Given `qa-plan` is opted in, When the controller follows `plugin/skills/feature-start/stages/f4-qa-plan.md`, Then it submits `qa-plan.md` to the F2 engine and asks the person only for F2’s escalation. Given `qa-plan` is not opted in, When the controller follows that prompt, Then it still asks “Approve this QA plan and its scenario coverage?”.
- Given `plan` is opted in, When the controller follows `plugin/skills/feature-start/stages/f5-plan.md`, Then the `reviewer` run is the F2 critic, F2’s valid verdict is what allows `feature approve`, and the prompt does not ask “Any changes before the reviewed plan is approved?”. Given `plan` is not opted in, When the controller follows that prompt, Then that feedback ask remains, and the stage remains the feedback check the prompt describes today.
- Given the critic launch fails, times out, or returns a malformed verdict, When the controller follows any of these three prompts, Then the next action is F2’s single retry, then a failed round, and the prompt does not stop with no next step.
- Given a blocking critic round and a round still remains under the cap of 3, When the prompt continues, Then it resumes the author with the findings, records the author revision through F2, and runs the critic on the new revision.
- Given the person requests changes at escalation, When the prompt continues, Then it resumes the author and asks the person to decide. It does not start another critic round.
- Given these prompts are updated, When idea, PRD, sign-off, and merge prompts are read, Then those prompts are unchanged.

### F5. Plan-gate wait recording

**Amended (2026-11-13):** This slice owns the wait measurement from Outcome 2, including a pre-opt-in ask whose ready time comes from git.

As a coordinating user, I want the wait from “document ready for approval” to the approval commit, split by how the gate ended, so idle time at plan gates is measured.

- Given an `hld`, `qa-plan`, or `plan` document is submitted for approval, When the F2 engine accepts it on the critic path, or the F4 human-path prompt asks the person, Then a gate-start event is stored for that feature, stage, and F2 revision hash, with the submission time. That event is “ready”. A later submit of the same revision hash does not move the time. The event uses F2’s durable record and survives a controller restart.
- Given that document is approved, When the wait is computed, Then the wait is the `feature approve` commit time minus the gate-start time. The cohort is critic-approved when a critic verdict approved it, escalated when a human verdict approved it after F2 escalated (including when the person requested changes and later approved), and human-path when the critic never took the gate.
- Given F12 classifies the gate as open before opt-in, When the wait is computed, Then the ready time is the earlier of the times that exist before opt-in: the commit time of the earliest ready-form commit of that stage doc, and the gate-start event time. The cohort is human-path. The wait is the approval commit time minus that ready time. **Amended (2026-11-13):** this is the pre-opt-in ask, and it is recorded even when no gate-start event exists.
- Given a gate has no gate-start event and F12 does not classify it as open before opt-in, When wait is reported, Then that gate is omitted, and it is not reported as zero.
- Given a feature and stage whose wait was computed, When the record is read back, Then it returns the cohort and the wait for that gate. F6, F7, and F8 show the verdict audit; the wait itself is this record.

### F6. Audit on feature stage and status

As a person accountable for a feature, I want `feature stage` and `status` to show the F2 audit for the feature a run is actually in, so I can see the verdict next to the work.

- Given a run’s cwd is inside a feature worktree, When `status` or `maestro feature stage` needs a feature, Then it resolves that feature with `refFor` in `src/feature/surface.ts` (the existing cwd-and-branch resolution). A cwd that does not resolve to a feature adds no audit.
- Given the resolved feature has one or more F2 verdict records, When `maestro feature stage` reports it, Then the report shows each plan gate’s audit: findings, strongest objection, verdict, same-runtime mark, round number, and the escalation summary when the gate escalated.
- Given the resolved feature has those records, When `status` reports a run in that worktree, Then `status` shows the same audit once for that feature. Today `src/dispatch/status.ts` reports runs and has no feature-gate audit; this slice adds the audit and leaves every other `status` field as it is.
- Given the resolved feature has no F2 verdict record, When `feature stage` or `status` reports it, Then the output is unchanged from today.

### F7. Audit in session wrapup

As a coordinating user, I want the session wrapup to include the same audit for features that session touched, so the end-of-session note matches the stage doc. **Amended (2026-11-13):** the audits are captured before wrapup removes a merged worktree.

- Given wrapup will remove a merged worktree (`wrapupFinalize` runs the `remove` step in `src/session/wrapup.ts` before `wrapupSummary`), When finalize begins, Then each prepared worktree’s feature ref, resolved through `refFor`, and its F2 plan-gate audits are captured before any removal.
- Given the wrapup summary is written (`src/session/summary.ts`, `src/session/wrapup.ts`), When it includes audits, Then it builds them from that capture, including a feature whose worktree was removed earlier in the same wrapup. The captured audit includes the escalation summary when the gate escalated.
- Given a session feature has no F2 verdict record, When the wrapup summary is written, Then the wrapup text is unchanged from today.
- Given several features in the session have audits, When the summary is written, Then each feature is identified by its ref, and one feature’s audit is not attributed to another.

### F8. Agent-approved gates section on the PR

As a person reading a pull request, I want one Agent-approved gates section taken from the F2 audits, so a repeated `pr_create` does not duplicate it or drop the text I wrote.

- Given `pr_create` creates or updates a pull request, When the worktree cwd resolves through `refFor` to a feature with F2 verdict records, Then `pr_create` writes a single section titled “Agent-approved gates” between the HTML comments `<!-- maestro:agent-approved-gates:start -->` and `<!-- maestro:agent-approved-gates:end -->`, and the section contains those audits.
- Given the caller’s body already contains that comment pair, When `pr_create` runs again, Then it replaces only the text between the markers and leaves the rest of the caller’s body in place, including a `Closes` line `src/pr/create.ts` already appends.
- Given the worktree cwd resolves to no feature, or the feature has no F2 verdict record, When `pr_create` creates or updates the pull request, Then it does not add the section, and if an older marked section is present it removes that marked section and leaves the rest of the body.

### F9. ANSI terminal panels in `maestro serve`

**Amended (2026-11-13):** Supported codes, the line cap, escaping, and the `.txt` / `.ansi` routes are requirements.

As a CLI or MCP feature author, I want terminal frames served as safe terminal panels, so a reviewer can read the command, the output, and the error text.

- Given a `.txt` or `.ansi` frame is requested on a feature mockup route (`/mockups/<prd>/<feature>/<file>`) or a ux-review route (`/ux/<slug>/...`), When `maestro serve` renders it, Then the response is an HTML terminal panel. SGR bold (parameter 1) and the standard foreground and background colours (30–37, 39, 40–47, 49, 90–97, 100–107), plus reset (0), keep their colour and bold. Every other control sequence is stripped. All text is HTML-escaped with the same escaping as `escapeHtml` in `src/serve/markdown.ts`. This slice adds no runtime dependency.
- Given the frame is longer than 500 lines, When the panel is rendered, Then the panel shows the first 500 lines and a visible notice that the rest was truncated.
- Given the frame is empty, or contains no ANSI codes, When the panel is rendered, Then the page shows the text as plain text, still HTML-escaped, with no colour spans.
- Given the frame contains an error state, When the panel is rendered, Then the error text is visible in that panel.
- Given the feature mockup index (`/mockups/<prd>/<feature>/`) and the ux-review index, When they list files, Then they list `.html`, `.txt`, and `.ansi`. The shared matcher `MOCKUP_RE` in `src/ux/check.ts` accepts `.txt` and `.ansi` as well as `.html` and `.htm`. The feature UX check in `src/feature/check.ts` already accepts a `mockups/...` path of any extension; this slice does not describe that check as HTML-only.
- Given an HTML mockup on those routes, When it is served, Then HTML serving stays as it is.

### F10. Feature UX approval on the rendered page

**Amended (2026-11-13):** The controller opens a feature mockup URL and asks in the pane. Approval hashes every renderable file under `mockups/`. A hybrid feature produces both artifact kinds. Adding, changing, or removing one of those files reopens UX.

As a person approving a feature’s UX, I want the rendered page opened for me, and I want a later edit to a mockup or frame to reopen UX, so I judge the screens and output I will see.

- Given a UI feature on the new UX path, When the UX artifact is produced, Then it includes HTML mockups under the feature’s `mockups/` folder and snapshots under `versions/`. Given a CLI or MCP feature, When the UX artifact is produced, Then it includes `.txt` or `.ansi` frames for the command output and for error states, rendered by F9. Given a feature has both a UI surface and a CLI or MCP surface, When the UX artifact is produced, Then it includes both, and both appear on the same rendered page.
- Given the controller asks for feature UX approval, When it calls `open_page` with the feature ref and `kind: 'ux'`, Then the tool returns `<serve-origin>/mockups/<prd>/<feature>/`, where `<prd>/<feature>` is the feature folder under `.maestro/docs/features/`. The controller prints that URL and asks for approval in the pane. The ask is not a control embedded in the mockup HTML.
- Given the person approves in the pane, When `feature approve` stamps `ux.md`, Then the approval record stores a hash of the exact bytes of every renderable file under the feature’s `mockups/` folder, including nested files. Renderable files are `.html`, `.htm`, `.txt`, and `.ansi`. The set is that whole folder, not only the files `ux.md` names. The record survives a controller restart. The high-level design chooses the same file-or-table durability as F2.
- Given the feature mockup page is served, When it lists files, Then it lists exactly that renderable set and no other file.
- Given a renderable file under `mockups/` is added, its bytes change, or it is removed, When `deriveStage` runs, Then UX is not ready and the feature returns to the UX stage. A change that only touches `ux.md` still uses today’s changed-since-approval check as well.
- Given `src/ux/init.ts`, `src/ux/check.ts`, and the feature UX check still require `ux.md`, When UX is written, Then `ux.md` is a short index that points at the rendered mockups and frames and keeps the sections those checks require. The index is not the artifact under judgement.
- Given the index names a missing file, a path that escapes `mockups/`, or a file that is not `.html`, `.htm`, `.txt`, or `.ansi`, When the feature UX check or `src/ux/check.ts` runs, Then the check fails and names that path. `feature approve` already refuses while the check fails.
- Given the feature UX prompt `plugin/skills/feature-start/stages/f2-ux.md` runs for a feature on this path, When it asks for approval, Then it uses the `open_page` URL above and the pane ask. A change request still goes through `ux-designer` and the live annotator. The frames stay static rendered frames.
- Given the feature UX stage is entered on this path, When the controller starts it, Then a UX gate-start event is stored for that feature, in the same durable way as F5’s event, so F13 can tell the stage has started.

### F11. ux-review on the rendered page

**Amended (2026-11-13):** Settlement hashes every renderable file under the ux-review `mockups/` folder, including nested files. Adding, changing, or removing one un-settles the review, and the page lists exactly that set.

As a person running `/maestro:ux-review` before a PRD, I want the same rendered page, the same frames, and a check that rejects a bad index, so the pre-PRD review judges the mockups the feature path will judge.

- Given `/maestro:ux-review` produces a review under `.maestro/docs/ux/<slug>/`, When the artifact is written, Then it reuses `mockups/`, `versions/`, and the live annotator. UI screens are HTML mockups. CLI or MCP output is `.txt` or `.ansi` frames, error states included, rendered by F9. A review with both surfaces includes both on `/ux/<slug>/`.
- Given the controller asks the person to approve the review, When it calls `open_page` with the slug and `kind: 'ux'`, Then the tool returns the existing `<serve-origin>/ux/<slug>/` page, and the controller asks in the pane. Settle runs after that approval.
- Given settle records the review, When it commits, Then it stores a hash of the exact bytes of every renderable file under the ux-review `mockups/` folder, including nested files, with the same durability rule as F10. Renderable files are `.html`, `.htm`, `.txt`, and `.ansi`. The set is that whole folder, not only the files the index lists.
- Given the ux-review page is served, When it lists files, Then it lists exactly that renderable set and no other file.
- Given a hashed file’s bytes later differ, or a hashed file is missing, When `ux check` runs, Then it reports the review changed, and the controller treats the review as not settled.
- Given a renderable file is added under the ux-review `mockups/` folder after settlement, including a nested file, When `ux check` runs, Then it reports the review changed, and the controller treats the review as not settled.
- Given `ux.md` is still required by `src/ux/init.ts` and `src/ux/check.ts`, When the review is written, Then `ux.md` is a short index of the rendered files and keeps the sections those checks require.
- Given the index names a missing file, a path that escapes `mockups/`, or a file that is not `.html`, `.htm`, `.txt`, or `.ansi`, When `src/ux/check.ts` runs, Then the check fails and names that path.
- Given `plugin/skills/ux-review/SKILL.md` is updated, When a controller follows it, Then the approval ask is the rendered page in the pane, and the skill still does not edit `ux.md` or `mockups/` itself.

### F12. In-flight plan gates switch at the next gate

**Amended (2026-11-13):** An ask already open with the person finishes with the person. The critic starts at the next gate. A listed gate is open before opt-in when git shows a ready-form commit, or a gate-start event exists, before the stage was first listed. `feature approve` accepts a human verdict for that gate.

As a maintainer with features already running, I want an opt-in to apply at the next plan gate, so a config change does not take an ask away from the person who already has it.

- Given a stage is listed in `workflow.auto_approve`, When the gate is classified, Then it is open before opt-in if a ready-form commit of its stage doc, or a gate-start event, is dated before the opt-in moment. Ready form means that committed document passes `feature check` and its Status is not Approved. The opt-in moment is the commit that first lists that stage, or the config load that first lists it when the listing is not yet committed. Classification is recomputed from git history. An uncommitted opt-in load time is kept in F2’s durable record, so a restart classifies the gate the same way.
- Given F12 classifies the gate as open before opt-in, When `feature approve` runs with a human verdict, Then it accepts that verdict, binds it to the F2 revision hash of the current document, and records the reason `pre-opt-in ask`. The critic does not take that gate. F5 records the wait in the human-path cohort.
- Given the earliest ready-form commit and any gate-start are both after the opt-in moment, or neither exists, When `feature approve` runs, Then the pre-opt-in human path does not apply and the gate uses F2 and F4.
- Given that pre-opt-in ask is finished, or the feature had no open ask, When the feature next enters a listed gate, Then that gate uses F2 and F4.
- Given a plan-gate document is already Approved, When the setting changes, Then that approval stays Approved and is not rewritten.

### F13. In-flight UX keeps the path it started

**Amended (2026-11-13):** UX has started when the feature UX folder has `ux.md` or any mockup or frame, or when the UX gate-start event exists.

As a maintainer, I want features that have already begun UX to keep that path, so turning on rendered mockups does not discard an approval or an in-progress UX folder.

- Given a feature’s UX folder has `ux.md`, or any `.html`, `.htm`, `.txt`, or `.ansi` file under `mockups/`, or F10’s UX gate-start event exists, When later stages run, Then UX stays on the path it started. A feature that already has an Approved `ux.md` on the prose path keeps that approval. `deriveStage` does not apply F10’s hash rule to a prose approval that has no hash record.
- Given a feature has none of those, When it enters the UX stage, Then it uses F10.
- Given an approval commit already exists for any stage document, When this slice ships, Then that commit is left as it is.

## Supporting backlog

These ship inside the slices above. They are called out so the backlog does not drop them.

- **`docs/setup.md`.** Owned by F1. The setting, the legal values, the default, and an opt-in example.
- **Feature-start skill prose.** Owned by F4 (`f3-hld.md`, `f4-qa-plan.md`, `f5-plan.md`) and F10 (`f2-ux.md`). Opt-in behavior, escalation, the rendered-page ask, and the critic-failure next step.
- **`/maestro:ux-review` skill prose.** Owned by F11 (`plugin/skills/ux-review/SKILL.md`).
- **Reviewer instructions.** Owned by F3 (`agents/reviewer.md`). Verdict shape, the four blocking reasons, the strongest objection, and round hand-off to F2.
- **Fakes and tests.** A fake reviewer for a complete approval, each blocking reason, a nit, a malformed verdict, a launch failure, and a timeout (F2, F3). The revision hash stays stable when the audit section or the Status line changes, and changes when other prose changes (F2). Gate-start and the three wait cohorts, a missing gate-start, and a pre-opt-in human-path wait taken from the earliest ready commit (F5, F12). `.txt` / `.ansi` routes, SGR colour and bold, stripped control sequences, HTML escaping, the 500-line notice, empty input, and the index matcher (F9). Hybrid pages, a missing or invalid index reference, an added or removed renderable file reopening UX, the page listing exactly the `mockups/` renderable set, and `open_page` returning the feature mockup URL (F10, F11). `status`, wrapup, and `pr_create` with an audit and with no audit, including a wrapup capture taken before worktree removal (F6, F7, F8).

## Out of scope

- **Auto-merge.** Merge stays a human gate (concept non-goal).
- **Auto sign-off.** Sign-off verdicts stay with the person (concept non-goal).
- **A judge or courtroom tiebreaker.** A third agent would replace the escalation to the person. Deadlock escalates, and after that the person decides (concept non-goal).
- **Clickable prototypes.** Mockups and terminal frames stay static rendered frames (concept non-goal). The approval ask is in the pane.
- **Idea and PRD gates.** The design (idea) gate and the PRD gate stay human gates (concept non-goal). F4 does not edit those prompts.
- **Red-team / blue-team review.** The concept defers it. It can force concrete failure scenarios and is more process than this release needs.
- **Removing `ux.md`.** Init and check still require the file (`src/ux/init.ts`, `src/ux/check.ts`, `deriveStage`). This release shrinks it to an index. Removal is a later change, after those checks no longer need the file.
- **A new ANSI library.** F9 uses the existing HTML escaper and a small SGR parser. A new runtime dependency is out.
- **Rewriting approvals already recorded.** F12 and F13 leave existing approval commits in place.

## Risks and open questions

- **Rubber-stamping (F2, F3).** The author and the critic may agree too easily, and a weak plan can pass unseen. The mitigations in this PRD are the `reviews:` preference for another runtime, the same-runtime mark when that preference cannot be met, and the required strongest objection. Whether that objection is real scrutiny or boilerplate is unmeasured. Confirming a blocking finding after the fact, and counting defects that escaped the critic, are later judgements. Outcome 4 only counts what the audit records.
- **Where the verdict record lives (F2).** The high-level design chooses a file or a store table. The requirement is fixed: the record survives a controller restart, `feature approve` reads it, and a store table is an append-only migration. The choice itself is a design input, not a product question.
- **Mockup drift (F10).** F10 reopens UX when an approved mockup or frame file changes. The built feature can still differ from the approved mockup. Sign-off remains the later check. This PRD does not add a drift check against the implementation.
- **Cost and time (F2).** Critic rounds add agent runs and wall-clock time. One retry on a failed launch adds another run. A deadlock still returns the gate to the person. Neither cost is measured here. F5 records the wait, and it does not set a budget.
- **Unmeasured improvement (Outcomes 1 and 2).** The drop from about six human gates to three, and the drop in controller idle time, are the concept’s aims. The plan feedback ask is included in that six and is a feedback ask today. F5 records the wait split. This PRD does not assert a measured improvement before that record exists.
- **Decision quality is an assumption.** The discovery notes recommend proceeding and watching critic quality in use. A project that sees unreliable approvals can leave `workflow.auto_approve` unset and keep today’s human gates.
