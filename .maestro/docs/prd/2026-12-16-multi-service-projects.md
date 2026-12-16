# Multi-service projects
**Status:** Draft

## Problem

Maestro's config, store, tracker, ports and lease gate each assume one repo per checkout (`src/config/checkout.ts`, `src/store/migrations.ts`, `src/tracker/select.ts:9-33`, `src/ports/assign.ts:50-116`). Teams that clone 5–20 service repos side by side in a shared directory hit three pains once a feature spans services: an API, event or schema contract drifts because each repo's session only sees its own slice; nothing orders cross-repo merges, so main can break between a provider merge and a consumer merge; and a human manually stitches together the plan, progress and testing that a single project lead could otherwise own. These pains come from the approved `maestro:idea` concept and the user's interview decisions (2026-12-16); there is no measured baseline yet for how often drift or merge-order breakage occurs, so the outcomes below are pilot-style acceptance criteria, not claims about current frequency.

The smallest useful version lets a team run one command from a shared workspace directory, get a pinned contract and a worktree-plus-lead per involved service, and land the resulting PRs through each repo's own merge gates in dependency order, holding and reporting on failure. Nothing here changes how a single repo used outside a project behaves.

## Who it serves

- **Small product teams with 5–20 service repos** cloned side by side in a shared directory, where a feature crosses service boundaries. They want one owner, one pinned contract and ordered landing instead of manually relaying context between repos.
- **Service owners** who run their own repo day to day. Their single-repo workflow (config, roles, tests, CI, merge queue) must keep working exactly as it does today, whether or not that repo ever joins a workspace or a project.
- **The project lead (an agent role)**, which coordinates a cross-service feature from a workspace-level worktree: it decides which services are involved, pins the contract, splits work across service leads, tracks progress and drives ordered landing. It does not write service code itself.
- **Service leads (existing per-repo role)**, which build against the pinned contract inside their own repo's conventions, report status to the project lead, and land through their own repo's existing merge gates.

## Outcomes

1. A cross-service feature started with one `start_work` call from the workspace repo produces a project worktree holding a PRD, plan and pinned contract, plus one worktree and lead per involved service on the same branch name — measured by inspecting the resulting worktrees and project-worktree contents after a pilot project starts.
2. Every contract change pinned for a project is additive or backward-compatible and reviewed as an approved workflow doc before any service worktree opens against it — measured by auditing contract.md approvals against the services' diffs in the pilot's first three projects.
3. A pilot project's PRs land in the declared providers-first order through each service's own existing merge gates, and a failing step holds the remaining order and reports rather than letting a later consumer merge ahead of a failed provider — measured by exercising at least one induced failure during the pilot and confirming the hold and resume behavior.
4. A repo exercised outside any project, before and after this feature ships, keeps identical single-repo behavior for config loading, the store, the tracker, ports and the merge queue — measured by running the existing single-repo test suite unchanged and by a manual smoke check of `start_work`, dispatch and merge in a repo never added to a workspace.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Workspace detection and config | Workspace foundation | Teams; service owners | — | — |
| F2 | Workspace repo | Workspace foundation | Teams | F1 | — |
| F3 | Workspace-wide state store | Workspace foundation | Project lead; service leads | F2 | — |
| F4 | Project start from the workspace | Project lifecycle | Teams; project lead | F2, F3 | — |
| F5 | Pinned contract doc | Project lifecycle | Project lead; service leads | F4 | — |
| F6 | Per-service worktrees on a shared branch | Project lifecycle | Project lead; service leads | F4, F5 | — |
| F7 | Workspace-wide controller cap | Coordination | Project lead; service leads | F3 | — |
| F8 | Lead coordination | Coordination | Project lead; service leads | F4, F6 | — |
| F9 | Workspace tracker epic | Landing and tracking | Teams; service leads | F4 | — |
| F10 | Workspace-wide ports | Landing and tracking | Service leads | F3, F6 | — |
| F11 | Project-aware kickoff and wrapup | Landing and tracking | Teams; project lead | F4, F6 | — |
| F12 | Providers-first ordered landing | Landing and tracking | Project lead; service leads | F5, F6, F8, F9 | — |

### F1. Workspace detection and config

As a team running `/maestro:configure` from a shared directory of service repos, I want setup to detect the service repos and propose a workspace config, so the workspace knows which services exist and in what order they depend on each other without hand-written YAML.

- Given a shared directory contains subdirectories that are git repos with their own `.maestro/config.yml`, When setup runs against that directory, Then it lists each as a detected service with its relative path and proposes a dependency order inferred from signals such as shared package dependencies or OpenAPI/proto client references, for the user to confirm or edit before anything is written.
- Given a subdirectory is a git repo without a `.maestro/config.yml`, When setup detects it, Then it offers to configure that repo; if the user declines, setup excludes it from the workspace and it cannot join a project until configured and re-detected.
- Given detection runs again after services are added or removed from the shared directory, When the user re-runs setup, Then it diffs against the existing workspace config, proposes additions and removals, and leaves the user's prior dependency-order edits intact for services that still exist.
- Given a repo is used directly, outside any shared directory setup ever scanned, When any existing single-repo command (`start_work`, dispatch, `issue_*`, ports) runs in it, Then its config loading, store, tracker and ports resolve exactly as before this feature, with no workspace lookup attempted.

### F2. Workspace repo

As a team, I want the shared directory to have its own small git repo once services are detected, so a project's worktree, PRD, plan and pinned contract have a real git home with branches, PRs and history.

- Given setup has detected services in a shared directory with no existing workspace repo, When the user confirms the proposed workspace config, Then setup creates a git repo at the shared directory root (if one does not already exist there) and writes the confirmed workspace config to `.maestro/workspace.yml` in an initial commit.
- Given a workspace repo already exists at the shared directory root, When setup runs again, Then it reuses that repo and commits config changes to it instead of creating a second one.
- Given the workspace repo exists, When a project is later started (F4), Then the project's worktree, PRD, plan and pinned contract are created inside the workspace repo, not inside any service repo.

### F3. Workspace-wide state store

As the project lead, I want one authoritative store for workspace-wide state, so the controller cap, cross-service ports and the project registry have a single source instead of being guessed from N per-repo stores.

- Given the workspace repo exists, When it is first used for a project, Then Maestro creates a `node:sqlite` store at `<workspace repo>/.maestro/maestro.db` using the same append-only migration pattern as a service repo's own store (`src/store/migrations.ts`), scoped to the workspace repo the same way an existing per-repo store is scoped to its `mainCheckout`.
- Given this store exists, When a project is started, Then it records the project's declared services, branch name, dependency order snapshot and link to the pinned contract, so the project lead and any later `maestro status` or audit can read project state from one place.
- Given this is a new, separate store rather than a change to `~/.maestro/leases.db` or any service repo's own `maestro.db`, When workspace-layer migrations ship, Then they add no schema change to the shared lease database and no schema change to any service repo's own store, keeping both compatible across branches.

This store exists because the workspace is itself a git repo (F2), so it gets the same per-repo store pattern every repo already has, rather than inventing a new shared-state mechanism or overloading `leases.db`, which is reserved for the machine-wide lease gate (F7).

### F4. Project start from the workspace

As a team member, I want one `start_work` (or `maestro start`) call from the workspace repo to start a cross-service project, so I get a project worktree, a project lead and a place for the PRD and plan without manually wiring repos together.

- Given the user runs `start_work` (or `maestro start`) from the workspace repo with a project description, When it starts, Then Maestro creates a project worktree on a new branch inside the workspace repo and spawns a project lead controller session in it, recorded in the workspace store (F3).
- Given the project lead session starts, When it begins work, Then it writes a PRD and plan into the project worktree and proposes which workspace services are involved, using the workspace config's declared service list (F1) as its candidate set.
- Given the project lead has not yet pinned a contract, When it proposes service worktrees, Then it does not open any service worktree yet — pinning the contract (F5) is its first deliverable, and per-service worktrees (F6) open only after the contract is pinned.
- Given `start_work` is run from inside a service repo directly rather than from a workspace repo, When it starts, Then it starts a normal single-repo feature exactly as today, with no project worktree, no project lead and no workspace lookup.

### F5. Pinned contract doc

As the project lead, I want to pin a `contract.md` plus native spec files as the project's first deliverable, so every service builds against one agreed, reviewed contract instead of diverging.

- Given the project lead has proposed which services are involved, When it drafts the contract, Then it writes `contract.md` in the project worktree summarizing each cross-service change (provider, consumers, compatibility) and links native spec files (OpenAPI, proto, JSON Schema, SQL, etc.) committed alongside it in the workspace repo.
- Given a drafted contract is ready, When it is reviewed, Then a human approves it as a workflow doc (the same approval gate other Maestro workflow docs use) before any service worktree opens against it; there is no automated drift check in this version.
- Given a contract is approved, When the project lead evaluates a later change to it, Then it accepts the change only if it is additive or backward-compatible for services that have already started against the prior version; a breaking change requires a new contract revision and is flagged to the human rather than silently applied.
- Given the contract declares a dependency order for this project that narrows the workspace's declared order (F1), When ordered landing runs (F12), Then it follows the contract's order for this project, not the workspace default.

### F6. Per-service worktrees on a shared branch

As the project lead, I want a worktree and lead opened in every service the contract involves, on the same branch name, so each service builds its slice in its own conventions without a human doing it by hand.

- Given a contract is pinned and names the involved services and a branch name, When the project lead opens service worktrees, Then it creates a worktree on that exact branch name in each involved service repo and starts that repo's own lead in it, using that repo's existing single-repo worktree and lead machinery unchanged.
- Given a target service repo already has a worktree or local branch with that exact name, When the project lead attempts to open it, Then it fails fast for that service only, reports the collision (existing worktree or branch path) to the human through the project lead, and does not rename or force anything; the human resolves the collision (delete, rename, or pick a different branch name for the whole project) before the project lead retries that service.
- Given all involved services opened successfully, When the project lead reports status, Then it lists one worktree-and-lead pair per involved service, each working against the pinned contract.
- Given a single-service repo opens a worktree for ordinary work with no project involved, When that worktree and lead start, Then it behaves exactly as it does today, with no shared-branch-across-repos concept applied.

### F7. Workspace-wide controller cap

As an operator, I want a project's N service leads to count against the same controller cap as any other dispatch, with the project lead exempt, so a cross-service project cannot silently blow past the machine's concurrency limit.

- Given the existing global lease gate at `~/.maestro/leases.db` already enforces a machine-wide (not per-repo) concurrency threshold (`src/lease/db.ts`, `src/lease/gate.ts`), When a service lead is dispatched as part of a project, Then it acquires a lease through that same gate like any other dispatched controller, so the existing cap already covers cross-repo projects without a second, separate counter.
- Given the project lead itself coordinates but does not write service code, When it starts or stays running, Then it is marked exempt from the lease gate via an additive `lease_meta` field, so a long-lived project lead never itself counts toward or blocks the cap.
- Given the cap is reached while a project still has services waiting to start their lead, When the project lead requests the next dispatch, Then it queues remaining service leads providers-first (per the contract's dependency order), so a blocked provider is never queued behind a consumer that cannot build yet anyway.
- Given this is an additive `lease_meta` minor change, When it ships, Then it does not bump the leases database's major schema version and remains readable by other branches per the existing shared-lease-db compatibility rule.

### F8. Lead coordination

As the project lead, I want a workspace task tree with one subtree per service, and gated status reports from each service lead, so I can track progress without polling every repo by hand.

- Given a project is started, When the project lead builds its plan, Then it creates a workspace task tree (stored in the workspace store, F3) with one subtree per involved service, each task scoped to that service's slice of the contract.
- Given a service lead reaches a coordination gate (contract acknowledged, its PR green, or its PR merged), When it reports, Then it updates its subtree's task state and sends a `report_to`/`SendMessage`-style notification identifying its repo and run, which the project lead receives regardless of which service repo the service lead is running in.
- Given `report_to` and inbox/task-tree primitives are currently scoped to one repo's store (`src/worktree/worktree.ts:17-20`), When a service lead's message targets the project lead, Then the message resolves by a (service repo path, run id) pair recorded against the workspace task tree, rather than assuming the sender and recipient share one `mainCheckout`; this cross-repo routing is the one piece of this slice that needs HLD-level design (see Risks).
- Given the project lead asks a service lead a question or gives a correction, When it sends it, Then the service lead receives it through the same cross-repo routing and can `resume` from it exactly as an in-repo message today.

### F9. Workspace tracker epic

As a team, I want one epic for the project and one linked issue per service, so the project's scope is visible from the workspace down to each repo's own backlog.

- Given a project is started, When the project lead files tracking, Then it creates one epic in the workspace repo's own issue tracker (resolved the same way `trackerFor` resolves any repo's tracker, `src/tracker/select.ts:9-33`) describing the project and listing its involved services.
- Given a service is involved in the project, When its work is scoped, Then a task issue is filed in that service's own tracker (its own repo), and both issues cross-reference each other by URL in their bodies — since GitHub does not support a parent-child link across two different repos, the workspace epic's body lists each service issue's URL and each service issue's body links back to the workspace epic's URL.
- Given the project's epic or a service issue changes state, When `issue_update` is used by the owning lead, Then only that lead's own repo's issue state is updated directly; cross-repo state is inferred from reading the linked issue, not synchronized automatically.

### F10. Workspace-wide ports

As a service lead working inside a project, I want my service's ports allocated workspace-wide and discoverable by other services in the same project, so the services can run together without colliding.

- Given a project's service worktrees are opened (F6), When each requests ports, Then allocation is keyed by workspace, branch and service in the workspace store (F3) rather than purely per-repo (`src/ports/assign.ts:50-116`), guaranteeing no two services in the same workspace get the same port for that branch.
- Given one service in the project needs to reach another service's assigned port, When it calls the existing ports tool, Then it can discover the other service's allocated port for the same branch through the workspace store, scoped to services in the same project.
- Given a repo's worktree is not part of any project, When it requests ports, Then allocation behaves exactly as today, resolved against that repo's own store with no workspace lookup.

### F11. Project-aware kickoff and wrapup

As a team member, I want kickoff and wrapup run from the workspace repo to cover every service in the project as one unit, so I don't run them N times by hand.

- Given a project has service worktrees open, When kickoff or wrapup is run from the workspace repo for that project, Then it invokes each involved service's own existing per-repo kickoff/wrapup logic in turn and reports a combined result, without changing what either step does inside a single service repo.
- Given kickoff or wrapup is run directly inside one service repo (not from the workspace), When it runs, Then it behaves exactly as it does today, with no project-awareness applied.
- Given a service fails its own kickoff or wrapup step during a project-aware run, When that happens, Then the combined report surfaces which service failed and the project-aware run does not silently mark the whole project done.

### F12. Providers-first ordered landing

As the project lead, I want the project's PRs to land through each repo's own merge queue in the contract's declared order, holding the rest and reporting on failure, so main never breaks between a provider and consumer merge.

- Given every involved service has a green PR ready to land, When the project lead drives landing, Then it enqueues each service's PR into that service's own existing merge queue one at a time, in the contract's providers-first dependency order (F5), waiting for each entry to merge before enqueuing the next.
- Given a provider's entry fails in its own repo's merge queue or gates, When that happens, Then the project lead holds every remaining entry in the order, does not enqueue any consumer, and reports the failure and the held order to the human via the lead-coordination channel (F8).
- Given a held project is fixed, When the failing service lead re-enqueues its fix and it goes green, Then the project lead resumes landing from that point in the order rather than restarting already-merged entries.
- Given landing partially completes and then holds, When main is inspected across the involved repos, Then every already-merged entry's contract usage remains additive or backward-compatible per F5, so the partially landed state does not break any repo's main.

## Out of scope

- **A virtual monorepo abstraction.** Services stay separate git repos and checkouts; this feature coordinates across them rather than merging them into one view.
- **A full release train with rollback.** Ordered landing holds and reports on failure; it does not roll back already-merged entries across repos.
- **Automated contract drift checking.** Contract review is human-gated in this version; automated checking is a candidate for a later iteration.
- **A project dashboard page.** Status is read through the workspace task tree, tracker epic and existing `maestro status`/`costs` tooling, not a new UI.
- **Multi-machine or multi-person ownership of one project.** One project has one human owner; multi-person coordination on shared design content is `team-design-room`'s scope, not this feature's.
- **Repos outside the shared workspace directory.** A project only spans services already detected into the workspace; adding an arbitrary outside repo to a project is not supported.
- **Atomic merges across repos.** Landing is ordered and sequential through each repo's own gates, never transactional across repos.
- **Any change to single-repo behavior.** A repo used outside a project, whether or not it has ever been added to a workspace, keeps its existing config, store, tracker, ports and merge-queue behavior unchanged (Outcome 4).

## Risks and open questions

- **Cross-repo message routing for lead coordination (F8) needs HLD design.** `report_to`, `SendMessage` and the task tree are built for one repo's store and one `mainCheckout`. This PRD's recommended answer is to route by a (service repo path, run id) pair recorded in the workspace store, but the exact transport (direct file/socket exchange between repo-scoped daemons vs. a small relay the project lead polls) is an implementation choice for HLD, not settled here.
- **Lease gate exemption mechanics (F7).** Marking the project lead exempt via an additive `lease_meta` field is this PRD's recommended approach because it avoids a leases.db major-version bump, but the exact field and how the gate's existing capacity check reads it needs confirmation against the current `src/lease/db.ts` schema during HLD.
- **Cross-repo issue linking (F9) is reference-only.** GitHub has no native cross-repo parent-child link, so the workspace epic and service issues cross-reference by URL rather than through `issue_link`'s native parent/blocked_by relations (which are same-tracker only). If a future tracker backend supports cross-repo linking, this can be revisited.
- **Branch-name collision handling (F6) is fail-fast, not automatic.** Choosing not to auto-rename on collision keeps this version simple and avoids surprising a service owner with a branch they didn't expect, but it means a project can stall on one service's naming conflict until a human intervenes. If this proves disruptive in practice, an auto-suffix convention could be proposed as a follow-up.
- **Dependency-order inference quality (F1) is unverified.** Setup proposes an order from signals like shared package dependencies and OpenAPI/proto client references, but this PRD has not validated how reliable that inference is across real workspaces; the user always confirms or edits it, so a wrong proposal is correctable, not silently acted on.
- **Enforcement of "additive or backward-compatible" (F5) is manual.** There is no automated compatibility check in this version; a human approving the contract is the only gate. A reviewer could approve a breaking change by mistake, which is the same risk automated contract-drift checking (explicitly out of scope here) would address later.
- **Nested or overlapping shared directories are undefined.** Workspace detection (F1) runs against the one directory explicitly passed to `/maestro:configure`; this PRD does not define behavior if two configured workspaces' directories overlap or nest, and recommends treating that as unsupported until a real case appears.
