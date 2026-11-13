# Agent-approved plan gates and rendered-mockup UX — PRD discovery notes

Source: approved `maestro:idea` concept, `/home/fugufish/Code/maestro/.maestro/runs/ideas/2026-11-13-agent-gates-mockup-ux.md`; interview decisions supplied in the discovery brief. Repository facts below are cited to source files and line numbers.

## Concept (from maestro:idea)
**Pitch:** A feature asks its human only three things (the rendered UX mockup, the sign-off, and the merge), while adversarial agents argue out and approve the HLD, QA plan and implementation plan.

### Problem
Every feature stops for a human verdict at each stage: design/UX, architecture (HLD), QA plan, implementation plan, sign-off and merge. In practice the user approves most HLDs, QA plans and implementation plans on the recommended option after a quick skim. Controllers sit idle waiting on those gates, and the coordinator spends its time relaying them. UX reviews are prose markdown docs, which are a poor way to judge what the user will actually see.

### Who it's for
The Maestro user who runs many feature controllers in parallel (for example, the maestro and sagaly-ex coordinators) and wants to spend attention only on product-visible decisions.

### The idea
- **Agent-approved plan gates.** For the HLD, QA plan and implementation plan stages, approval comes from a critic agent instead of the user. The critic runs the `reviewer` role, preferably on a different runtime from the author (as `reviews:` routing does today), and approves when it has no blocking findings. If 3 rounds pass without approval, the gate escalates to the user with both sides' arguments summarised. The critic's findings and verdict are recorded in the stage doc as an audit trail.
- **Rendered-mockup UX.** The UX stage no longer produces a UX markdown doc. It produces fully rendered mockups served in the Maestro app (the worktree's docs and serve server): HTML mockups for UI features, and rendered terminal frames for CLI and MCP output, error states included. The user approves the UX there.
- **The human keeps three gates:** UX (on the rendered mockup), sign-off verdicts, and merge.

### What makes it remarkable
Three human gates per feature. Everything else is argued out by agents, with an audit trail you can read.

### Smallest valuable version
- A project setting `workflow.auto_approve: [hld, qa-plan, plan]`.
- For listed gates, `feature approve` takes approval from a critic `reviewer` run on a different runtime with no blocking findings, for up to 3 rounds, and then escalates to the user with a summary.
- Critic findings and verdict are recorded in the stage doc.
- The UX stage outputs a rendered HTML mockup, or terminal-frame mockups for CLI features, served in the Maestro app; the user approves the UX there instead of reading a UX markdown doc.

### Outcomes
- Per-feature human gates drop from about 6 to 3.
- Controllers stop idling on plan-stage gates.
- UX approvals are made on what the user will see.

### Not doing
- Auto-merge.
- Auto sign-off.
- A judge or courtroom tiebreaker model.
- Clickable interactive prototypes beyond static rendered frames.
- Changes to the design (idea) or PRD gates.

### Directions considered
- Red team vs blue team (bold): it forces concrete failure scenarios, but is heavier than needed for a first version and could follow later.
- Courtroom with a judge agent (wild): it adds a third agent and removes the human escalation path the user wants.
- Mockup-first only (1/10th): it drops the main win, fewer gates for the user.

### Risks
1. Rubber-stamping: the author and critic agree too easily, so weak plans get through unseen. Mitigations: a different runtime, and requiring the critic to list its strongest objection.
2. Mockup drift: the built feature differs from the approved mockup, and sign-off only catches it late.
3. Cost and time: critic rounds add agent runs and wall-clock time, and deadlocks still bring gates back to the user.

### Settled vs. open for P1
**Settled:** Human gates are UX, sign-off and merge only; agents approve the HLD, QA plan and implementation plan. Deadlock escalates to the user after about 3 rounds, with both sides summarised. Terminal-frame mockups are used for CLI and MCP features. The critic is the reviewer role on a different runtime. The setting is opt-in per project.
**Open:** The exact round cap and what counts as "blocking". Whether the critic must name its strongest objection even when approving. The mockup file format and how the docs server renders terminal frames. How a mockup relates to `/maestro:ux-review` and its live proxy annotator. How the audit trail shows in status and wrapup. Whether existing features in flight switch over or keep human gates.

## Interview answers (2026-11-13)

These are discovery decisions supplied in the brief, not observations from production:

- **Round cap and blocking:** Allow 3 critic rounds, then escalate to the user with both sides summarised. A finding blocks approval when the critic marks it blocking for correctness, a missing requirement, an untestable plan, or a contradiction with the PRD/HLD. Nits do not block.
- **Strongest objection:** The critic must always state its strongest objection, including when it approves. An approval without that objection is invalid and counts as a failed round. Record the objection in the audit trail.
- **UX workflow and files:** Extend `/maestro:ux-review`, reusing its `mockups/` and `versions/` folders and live annotator. The approval action moves from `ux.md` prose to the rendered mockup page. `ux.md` becomes a short index or is removed.
- **Terminal frames:** Store terminal frames as plain text in `.txt` or `.ansi` files, including the command and its output; include error states. The docs server renders these files as styled terminal panels with ANSI colours.
- **Audit trail surfaces:** Show the audit trail in the stage doc, feature stage/status, session wrapup summary, and PR description. `pr_create` adds an “Agent-approved gates” section.
- **Existing work:** In-flight features switch at their next gate. UX switches to mockups only for features that have not started UX.

## Problem

**Problem statement:** Feature work currently asks the user to approve multiple planning documents as well as UX, sign-off and merge. This creates approval waits at HLD, QA-plan and plan stages even when the user would accept the recommendation after a quick review. Separately, prose UX documents do not let users judge the rendered interface directly. The opportunity is to move those three planning approvals to an auditable reviewer process and make UX approval happen on the mockup itself, while preserving a user escalation path and the three user decisions named in the concept.

The approved concept says users usually approve the recommended plan option after a quick skim and that controllers idle at these gates. These are **claims in the source concept**, not independently measured rates or wait-time data; no interviews, issue evidence or gate telemetry were supplied beyond the decisions above.

## Users and needs

- **Maestro users coordinating many parallel feature runs:** want attention reserved for product-visible UX, sign-off and merge decisions. They need a clear escalation summary when critic rounds do not resolve a blocking dispute. The frequency and cost of current approval waits remain unmeasured.
- **Feature authors/controllers:** need clear gate outcomes and less idle time while planning documents are reviewed. They need the critic to identify a concrete strongest objection so approval does not become silent rubber-stamping.
- **Reviewer/critic agents:** need criteria for blocking findings, a round limit, runtime separation from the author when available, and a durable record of findings, objection and verdict.
- **Users reviewing UX:** need to inspect rendered screens and CLI/MCP output, including error states, through the existing live annotator. Existing `ux.md` conventions may still be required by tooling, so the transition must accommodate either an index file or its eventual removal.
- **Maintainers and feature teams with work in flight:** need opt-in configuration and predictable adoption at the next gate; features that have already begun UX retain the existing UX path under the supplied decision.

## Recommendation and alternatives

**Discovery recommendation:** Proceed to design the opt-in reviewer gates and rendered-mockup UX together. The supplied decisions close all concept Open items. The proposal is coherent with existing reviewer routing and mockup infrastructure, but the size of the wait reduction and the quality of automated gate decisions are not yet evidenced; instrument outcomes and preserve user escalation.

| Alternative | Evidence and trade-off | Assessment |
|---|---|---|
| Critic reviews for HLD, QA plan and plan; mockup approval for UX | This is the approved concept. Decisions supply explicit criteria, round cap, audit surfaces, adoption behavior and artifact formats. It retains a human escalation path. | Recommended for design; validate critic quality and wait reduction during use. |
| Keep human approval at every stage | Preserves direct user control, but leaves the reported relay and idle-time problem unchanged. There is no supplied wait telemetry to quantify the cost. | Baseline / fallback if critics cannot make reliable gate decisions. |
| Red-team/blue-team review | The concept says it can force concrete failure scenarios, with more work than needed for P1. | Defer as a possible later review mode. |
| Judge agent as tiebreaker | The concept says this adds a third agent and removes the desired user escalation. | Not recommended; conflicts with the stated escalation outcome. |
| Mockup-first only | Simpler initial UX change, but leaves the three planning approval gates in place and misses the main gate-reduction opportunity. | Does not achieve the primary intended outcome. |

## Assumptions to test and open questions

- **Decision quality:** Reviewer agents can reliably detect correctness problems, missing requirements, untestable plans and PRD/HLD contradictions, while avoiding unnecessary blocking. Track blocking findings later confirmed as valid, escaped issues, invalid approvals, and escalations.
- **Strongest objection usefulness:** Requiring an objection even on approval produces meaningful scrutiny rather than boilerplate. The objection format and how to assess its usefulness remain design questions.
- **Runtime separation:** `reviews:` routing can find a different runtime often enough for independent review; the concept calls for a different runtime, while current code only prefers another runtime (see Codebase facts). Define behavior when none is available.
- **Round definition and escalation:** The interview sets 3 rounds and blocking categories. Design must clarify whether a round is one critic response and how author revisions are included in the audit trail; retain escalation after the cap with both positions summarised.
- **Mockup approval interaction:** Reusing the live annotator and rendered page can replace prose approval while preserving accessible review and version comparisons. Validate with UX users; the brief does not specify exact approval controls.
- **Terminal rendering:** `.txt` and `.ansi` artifacts can safely preserve command, output, errors and ANSI color in docs-server panels. Define handling for unsupported escape sequences and long output during design.
- **Migration:** In-flight features switch only at their next gate, and only features not yet in UX move to mockup UX. Establish how configuration changes interact with an already-open gate.
- **Effectiveness:** The concept's approximate reduction from six gates to three and reduced controller idle time are desired outcomes, not measured results. Establish a baseline and measure gate wait time, user escalations, and review defects before asserting improvement.

## Codebase facts

- Stage derivation is in `src/feature/stage.ts:23-94` and derives status from documents, their Status lines, and approval commits via `changedSinceApproval`. No stage record is persisted; feature references are reconstructed in `src/feature/ref.ts:61-100`, with approval history in `src/feature/history.ts`.
- `featureApprove` in `src/feature/approve.ts:18-39` marks the document Approved and commits it. Approval is located by commit in `src/feature/history.ts:8-27`.
- Gate prompts are in `plugin/skills/feature-start/stages/f2-ux.md`, `f3-hld.md`, `f4-qa-plan.md`, and `f5-plan.md`. The plan stage currently says it is “not a required user approval gate.”
- The `Workflow` Zod schema is in `src/config/schema.ts:69,218-223`; `auto_approve` would be added there.
- `reviews:` tag routing in `src/dispatch/launch.ts:590-598` and `src/dispatch/wait.ts:248-251` prefers another runtime. This is preference routing, not a guarantee that a different runtime is available.
- UX initialization and checking require `ux.md` (`src/ux/init.ts`, `src/ux/check.ts`); the Screens section must reference HTML mockups. The `ux_*` tools are registered in `src/mcp/tools.ts:100-141`. Existing mockups live under `mockups/` and snapshots under `versions/`.
- `maestro serve` routes `/docs/`, `?raw`, `/mockups/<feature>/` and `/ux/<slug>/` in `src/serve/server.ts:536-672`. It has no ANSI rendering: `src/serve/markdown.ts:40-48` renders fenced code as ordinary code blocks.
- `status` in `src/dispatch/status.ts` has no feature or gate information. Session wrapup in `src/session/summary.ts` and `src/session/wrapup.ts` has no gate audit.

## Constraints

From repository `AGENTS.md`: source must use erasable TypeScript; runtime dependencies are limited to `yaml`, `zod` and `@modelcontextprotocol/server`; no native modules; the setting is opt-in per project; migrations in `src/store/migrations.ts` are append-only. The repository also limits environment reads to `src/config/` and `src/runner/` (with the documented OpenCode plugin exception), relevant if gate configuration or runtime routing is extended.

## Non-goals

- Auto-merge.
- Auto sign-off.
- A judge or courtroom tiebreaker model.
- Clickable interactive prototypes beyond static rendered frames.
- Changes to the design (idea) or PRD gates.
