# Agent-approved plan gates and rendered-mockup UX
**Status:** Draft

## Problem

Every feature stops for a person at UX, the high-level design (HLD), the QA plan, the implementation plan, sign-off, and merge. The approved concept says the person usually accepts the recommended HLD, QA plan, and implementation plan after a quick skim, that controllers sit idle at those gates, and that the coordinator spends its time relaying them. Those are claims in the approved concept. The 2026-11-13 interview settled the open product choices. It supplied no gate telemetry, issue evidence, or measured wait times, so this PRD does not treat those claims as measured rates.

The codebase matches the wait. `deriveStage` in `src/feature/stage.ts` advances only when each document is Approved and unchanged since its approval commit. `approve` in `src/feature/approve.ts` stamps that status and commits it. The feature-start prompts ask the person: `plugin/skills/feature-start/stages/f3-hld.md` and `f4-qa-plan.md` ask for approval, and `f5-plan.md` asks “Any changes before the reviewed plan is approved?” even though that prompt calls the plan stage a feedback check. UX approval is a prose `ux.md` plus HTML mockups. `maestro serve` can serve those mockups, and `src/serve/markdown.ts` renders fenced code as ordinary code blocks, with no ANSI terminal panel.

The question this PRD answers: can an opted-in project let a reviewer critic approve the HLD, QA plan, and implementation plan, with an audit a person can read and an escalation after three rounds, and can UX approval happen on a rendered mockup, while sign-off and merge stay with the person.

Constraints from `AGENTS.md` and the notes: source stays erasable TypeScript; runtime dependencies stay limited to `yaml`, `zod`, and `@modelcontextprotocol/server`; no native modules; environment reads stay in `src/config/` and `src/runner/` (plus the documented OpenCode plugin exception); store migrations in `src/store/migrations.ts` stay append-only. The setting is opt-in per project. The required audit record is the stage document, which already rides the approval commit in `src/feature/history.ts`.

## Who it serves

- **People coordinating many feature runs** (for example the maestro and sagaly-ex coordinators) need their attention on the rendered UX, the sign-off, and the merge, plus a short escalation summary when a critic cannot finish a plan gate.
- **Feature authors and controllers** need a listed plan gate to resolve without waiting on a person, and a concrete strongest objection so an approval is a review.
- **Reviewer agents** need blocking rules, a three-round cap, the existing preference for another runtime, and a durable record of findings, objection, and verdict.
- **People reviewing UX** need to judge rendered screens and CLI or MCP output, including error states, through the live annotator they already have.
- **Maintainers and teams with work in flight** need the setting off until a project opts in, and a predictable switch at the next gate.

## Outcomes

1. On a project that sets `workflow.auto_approve` to `hld`, `qa-plan`, and `plan`, a user-visible feature asks the person at three gates: the rendered UX, sign-off, and merge. The HLD, QA plan, and implementation plan ask the person only after three critic rounds fail to approve. The concept’s “about 6 to 3” counts today’s UX, HLD, QA plan, plan feedback ask, sign-off, and merge. That count is the concept’s claim, not a measured baseline.
2. A plan gate the critic approves opens no question to the person, so the controller is not idle waiting on them at that gate. This release records wait from “document ready for approval” to the approval commit, split by critic-approved, escalated, and left-on-the-human-path. No wait baseline was supplied. The split is the measurement. A lower idle time is the aim, and it is not claimed until the split exists.
3. The person approves UX from the rendered page: HTML mockups for a UI feature, and terminal frames for a CLI or MCP feature, error states included. The index `ux.md` is not the artifact they judge.
4. The audit makes these counts possible for opted-in gates: critic approvals, escalations, rounds that failed for a missing strongest objection, and findings marked blocking. Whether a blocking finding was later confirmed, and whether a defect escaped the critic, is a later judgement. This PRD sets no numeric bar for that judgement.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Opt-in `workflow.auto_approve` for plan gates | Gate config | Coordinating users; maintainers | — | |
| F2 | Critic approval for the HLD, QA plan, and plan | Critic gates | Controllers; reviewer agents | F1 | |
| F3 | Feature-start prompts for the critic gates | Critic gates | Controllers | F1, F2 | |
| F4 | Audit trail in stage, status, wrapup, and the PR | Audit | Coordinating users; maintainers | F2 | |
| F5 | ANSI terminal panels in `maestro serve` | Rendered UX | Users reviewing UX | — | |
| F6 | UX approval on rendered mockups | Rendered UX | Users reviewing UX | F5 | |
| F7 | In-flight features switch at the next gate | Adoption | Teams with work in flight | F1, F2, F3, F6 | |

### F1. Opt-in `workflow.auto_approve` for plan gates

As a maintainer, I want one project setting that names which plan gates a critic may approve, so the project opts in and UX, sign-off, merge, the idea, and the PRD stay with the person.

- Given a project config omits `workflow.auto_approve`, or sets it to an empty list, When the config loads, Then no stage is opted in and gate behavior is unchanged.
- Given `workflow.auto_approve` lists any subset of `hld`, `qa-plan`, and `plan`, When the config loads, Then exactly those stages are opted in, and the loaded value is what F2 and F3 read.
- Given the list names anything else, including `ux`, `signoff`, `merge`, `prd`, or `idea`, When the config loads, Then validation fails and the error names the rejected entry.
- Given the key is added on the `Workflow` object in `src/config/schema.ts`, When config is parsed, Then it uses the existing zod schema and adds no runtime dependency.

### F2. Critic approval for the HLD, QA plan, and plan

As a feature controller, I want a listed HLD, QA-plan, or plan gate approved by a reviewer critic that has no blocking finding and has named its strongest objection, so the gate escalates to the person only after three rounds fail.

- Given a stage is absent from `workflow.auto_approve`, When `feature approve` runs on that stage’s document, Then approval stays what `src/feature/approve.ts` does today: a passing check, an Approved stamp, and a commit.
- Given `hld`, `qa-plan`, or `plan` is listed, When the critic run starts, Then the critic is the `reviewer` role, tagged `reviews:` against the author run, and placement prefers another runtime the way `src/dispatch/launch.ts` and `src/dispatch/wait.ts` already prefer one.
- Given no other runtime can be selected, When the critic is placed, Then today’s preference routing still applies, and the design documents the same-runtime case before the gate ships (see Risks). This PRD does not make same-runtime review a failure or a success by itself.
- Given the critic returns findings, When it marks a finding blocking for correctness, a missing requirement, an untestable plan, or a contradiction with the PRD or the HLD, Then that finding blocks approval. A nit does not block. A finding marked blocking for any other reason does not block.
- Given the critic’s verdict has no blocking finding and states a strongest objection, When the verdict is judged, Then it is a valid approval. The objection is required on an approval and on every other critic response.
- Given a critic response states no strongest objection, When the verdict is judged, Then the response is invalid and the round counts as failed, including when the response tried to approve.
- Given a listed gate has no valid approval yet, When a critic round finishes, Then the round count increases by one, and a valid approval stops the loop. At most 3 critic rounds run. What a round contains, and how the author’s revisions appear in the audit, is fixed in design (see Risks).
- Given 3 critic rounds end without a valid approval, When the cap is reached, Then the gate escalates to the person with a summary of the author’s argument and the critic’s argument. The ask allows approval or a request for changes. There is no judge agent and no automatic tie-break. A further round budget after a change request is fixed in design (see Risks).
- Given a valid critic approval, or a person’s approval after that escalation, When `feature approve` runs on `architecture.md`, `qa-plan.md`, or `plan.md`, Then it stamps Approved and commits, and that commit contains the audit. `feature check` still passes: the audit is extra content, and the sections the checker already requires stay in place.
- Given a listed gate has neither a valid critic approval nor a person’s approval after escalation, When `feature approve` runs, Then it refuses and the document stays unapproved.
- Given a listed gate is reviewed, When the audit is written into that stage document, Then it records each round’s findings, the strongest objection, and the verdict, and it records the escalation summary when the gate escalated.

### F3. Feature-start prompts for the critic gates

As a controller following feature-start, I want the HLD, QA-plan, and plan prompts to run the critic when those stages are opted in, so the skill text does not put the idle wait back.

- Given `hld` is opted in, When the controller follows `plugin/skills/feature-start/stages/f3-hld.md`, Then it runs the F2 critic loop and asks the person only for F2’s escalation. Given `hld` is not opted in, When the controller follows that prompt, Then it still asks “Approve this architecture?” with today’s options.
- Given `qa-plan` is opted in, When the controller follows `plugin/skills/feature-start/stages/f4-qa-plan.md`, Then it runs the F2 critic loop and asks the person only for F2’s escalation. Given `qa-plan` is not opted in, When the controller follows that prompt, Then it still asks “Approve this QA plan and its scenario coverage?”.
- Given `plan` is opted in, When the controller follows `plugin/skills/feature-start/stages/f5-plan.md`, Then the `reviewer` run is the F2 critic, that critic’s valid approval is what allows `feature approve`, and the prompt does not ask “Any changes before the reviewed plan is approved?”. The person is asked only for F2’s escalation. Given `plan` is not opted in, When the controller follows that prompt, Then the feedback ask remains, and the stage remains the feedback check the prompt describes today.
- Given a blocking critic round under any of these three prompts, When another round is still allowed, Then the prompt resumes the author with the critic’s findings and runs the critic again, up to F2’s cap.
- Given these prompts are updated, When idea, PRD, sign-off, and merge prompts are read, Then those prompts are unchanged.

### F4. Audit trail in stage, status, wrapup, and the PR

As a person accountable for a feature, I want the critic audit on the surfaces I already check, so I can see what was approved without reconstructing the run.

- Given F2 has written an audit into a stage document, When `maestro feature stage` reports that feature, Then the report shows that audit for each such gate: findings, strongest objection, verdict, and the escalation summary when the gate escalated.
- Given the same audit, When `status` reports the session, Then it shows that same audit. Today `src/dispatch/status.ts` reports runs and lease state and has no feature-gate audit; this slice adds the audit and leaves the rest of `status` alone.
- Given a session ends, When the wrapup summary is written (`src/session/summary.ts`, `src/session/wrapup.ts`), Then the summary includes each agent-approved gate from that session: findings, strongest objection, verdict, and the escalation summary when the gate escalated.
- Given `pr_create` opens a pull request for a branch that has one or more F2 audits, When the body is submitted, Then `pr_create` adds an “Agent-approved gates” section whose content is those audits. The rest of the caller-supplied body stays as written.
- Given any of these surfaces, When they show an audit, Then they show the stage-document record from F2, and they do not keep a second trail of their own.

### F5. ANSI terminal panels in `maestro serve`

As a person reviewing a CLI or MCP feature, I want terminal frames drawn as coloured terminal panels in the docs server, so I can read the command and its output as they will look.

- Given a `.txt` or `.ansi` frame that contains a command and its output, When `maestro serve` renders that frame on the worktree’s docs or mockup routes, Then the page shows a styled terminal panel and keeps the ANSI colours in the file. Today `src/serve/markdown.ts` renders fenced code as an ordinary code block.
- Given the frame contains an error state, When the panel is rendered, Then the error text is visible in that panel.
- Given the frame contains an escape sequence or a length the renderer does not support, When the panel is rendered, Then the design’s documented fallback applies (see Risks) and the panel still shows the command and the output text.
- Given an HTML mockup on the existing `/mockups/<feature>/` or `/ux/<slug>/` route, When it is served, Then this slice leaves HTML serving as it is.

### F6. UX approval on rendered mockups

As a person approving UX, I want to approve a rendered HTML mockup or a rendered terminal frame, so I judge the interface I will see. `ux.md` stays only as the index the current checks require.

- Given a UI feature in `/maestro:ux-review` or in the feature UX stage, When the UX artifact is produced, Then it includes HTML mockups under the existing `mockups/` folder, snapshots under `versions/`, and the live annotator still collects feedback on the served page.
- Given a CLI or MCP feature, When the UX artifact is produced, Then it includes `.txt` or `.ansi` frames for the command output and for error states, and F5 renders those frames.
- Given the person is asked to approve UX, When the gate runs, Then they approve the rendered page `maestro serve` is showing. After that approval, `feature approve` stamps the index `ux.md`, because `deriveStage` in `src/feature/stage.ts` still advances on an Approved `ux.md`.
- Given `src/ux/init.ts`, `src/ux/check.ts`, and the feature UX check still require `ux.md`, When UX is written, Then `ux.md` is a short index that points at the rendered mockups and keeps the sections those checks require. The index is not the artifact under judgement. Deleting `ux.md` waits until those checks no longer require the file (see Out of scope).
- Given `src/ux/check.ts` treats only `.html` and `.htm` as mockups, When the index names a `.txt` or `.ansi` frame, Then the ux-review check and the feature UX check accept that frame as a screen mockup.
- Given the feature UX prompt `plugin/skills/feature-start/stages/f2-ux.md` runs for a feature on this path, When it asks for approval, Then the question is about the rendered page, and the controller opens that page the way the prompt already opens the UX doc.
- Given the notes leave the on-page controls unspecified, When the page is designed, Then design chooses those controls (see Risks), and the approval still happens on the rendered page.
- Given a change request on a mockup, When the next revision is made, Then it still goes through `ux-designer` and the live annotator. The frames stay static rendered frames.

F7 names which already-started features stay on the prose UX path. F6 is the path for every feature that takes the new one.

### F7. In-flight features switch at the next gate

As a maintainer with features already running, I want an opt-in to apply at the next gate, and I want UX left on its current path once it has started, so a config change does not rewrite an approval already given or discard UX work.

- Given a project sets `workflow.auto_approve` while features are in flight, When a feature next reaches a listed gate that is not already waiting on a person, Then that gate uses F2 and F3. A document that is already Approved stays Approved.
- Given a feature has not started UX, When it enters the UX stage, Then it uses F6. Assumption, taken from `deriveStage`: UX has not started when `ux.md` is absent.
- Given a feature has started UX, When later stages run, Then UX stays on the existing prose approval path. Assumption, same source: UX has started when `ux.md` exists.
- Given a listed gate is already waiting on an open human ask when the setting changes, When that ask is still unanswered, Then the design records whether the open ask finishes with the person or switches to F2 (see Risks). This PRD does not choose that case.

## Out of scope

- **Auto-merge.** Merge stays a human gate (concept non-goal).
- **Auto sign-off.** Sign-off verdicts stay with the person (concept non-goal).
- **A judge or courtroom tiebreaker.** A third agent would replace the escalation to the person. Deadlock escalates (concept non-goal).
- **Clickable prototypes.** Mockups and terminal frames stay static rendered frames (concept non-goal).
- **Idea and PRD gates.** The design (idea) gate and the PRD gate stay human gates (concept non-goal). F3 does not edit those prompts.
- **Red-team / blue-team review.** The concept defers it. It can force concrete failure scenarios and is more process than this release needs.
- **Removing `ux.md`.** Init and check still require the file (`src/ux/init.ts`, `src/ux/check.ts`, `deriveStage`). This release shrinks it to an index. Removal is a later change, after those checks no longer need the file.
- **Interactive approval beyond the rendered page.** The live annotator stays the feedback path. New prototype behavior is out.

## Risks and open questions

- **Rubber-stamping (F2).** The author and the critic may agree too easily, and a weak plan can pass unseen. The mitigations in this PRD are the `reviews:` preference for another runtime and the required strongest objection. Whether that objection is real scrutiny or boilerplate is unmeasured. The objection’s format, and how to judge that it was useful, are design questions. Confirming a blocking finding after the fact, and counting defects that escaped the critic, are later judgements. Outcome 4 only counts what the audit records.
- **Same-runtime review (F2).** `reviews:` prefers another runtime. It does not guarantee one. The behavior when every available runtime is the author’s is an open design input. This PRD does not choose it.
- **What a round is (F2, F3).** The cap is 3 critic rounds, then escalation with both sides summarised. The notes leave the contents of a round, and how the author’s revisions are written into the audit, to design. They also leave the round budget after the person requests changes at escalation.
- **Already-open ask (F7).** The notes say in-flight features switch at the next gate, and they leave the interaction between a config change and an ask that is already open. That case is open here.
- **When UX has started (F7).** Assumption, taken from `deriveStage`: started means `ux.md` exists, and not started means that file is absent. The notes say “not started” and “already begun” and do not name the file. An open UX stage that has not written `ux.md` yet falls under the already-open ask.
- **Mockup approval controls (F6).** Reuse of `mockups/`, `versions/`, and the live annotator is settled. The notes do not specify the controls on the rendered page. Design chooses them. Whether version comparison is enough for the people who review UX is something to validate in use.
- **A feature that is both a UI and a CLI or MCP surface (F6).** The notes assign HTML mockups to UI features and terminal frames to CLI and MCP features. They do not say what a feature with both surfaces produces. Open.
- **Terminal rendering limits (F5).** `.txt` and `.ansi` frames carry the command, the output, the error state, and ANSI colour. Handling of unsupported escape sequences and of long output is a design input. The panel still has to show the command and the output text.
- **Mockup drift.** The built feature can diverge from the approved mockup, and sign-off is the later check. This PRD does not add an earlier drift check.
- **Cost and time (F2).** Critic rounds add agent runs and wall-clock time. A deadlock still returns the gate to the person. Neither cost is measured here.
- **Unmeasured wait (Outcomes 1 and 2).** The drop from about six human gates to three, and the drop in controller idle time, are the concept’s aims. This release records the wait split and the gate each feature actually asked the person for. It does not assert a measured improvement before that record exists.
- **PR section when nothing was agent-approved (F4).** `pr_create` adds “Agent-approved gates” when the branch has F2 audits. The notes do not say whether a branch with no such audit still gets the heading. Open.
- **Decision quality is an assumption.** The discovery notes recommend proceeding and watching critic quality in use. A project that sees unreliable approvals can leave `workflow.auto_approve` unset and keep today’s human gates.
