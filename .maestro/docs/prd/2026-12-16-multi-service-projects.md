# Multi-service projects
**Status:** Draft

## Problem

Maestro's config, store, tracker and ports each assume one repo per checkout (`src/config/checkout.ts`, `src/store/migrations.ts`, `src/tracker/select.ts:9-33`, `src/ports/assign.ts:50-116`). Teams that clone 5–20 service repos side by side in a shared directory hit three pains once a feature spans services: an API, event or schema contract drifts because each repo's session only sees its own slice; nothing orders cross-repo merges, so main can break between a provider merge and a consumer merge; and a human manually stitches together the plan, progress and testing that a single project lead could otherwise own. These pains come from the approved `maestro:idea` concept and the user's interview decisions (2026-12-16); there is no measured baseline yet for how often drift or merge-order breakage occurs, so the outcomes below are pilot-style acceptance criteria, not claims about current frequency.

The smallest useful version lets a team run one command from a shared workspace directory, get a pinned contract and a worktree-plus-lead per involved service, and land the resulting PRs through each repo's own merge gates in dependency order, holding and reporting on failure. A repo that joins a workspace keeps every behavior it has today except that its ports now come from the workspace; a repo that never joins a workspace is unaffected in every respect.

## Who it serves

- **Small product teams with 5–20 service repos** cloned side by side in a shared directory, where a feature crosses service boundaries. They want one owner, one pinned contract and ordered landing instead of manually relaying context between repos.
- **Service owners** who run their own repo day to day. Once their repo joins a workspace, everything about their workflow (config, roles, tests, CI, merge queue) stays as it is today, except that their worktree ports now come from the workspace's shared pool instead of their own repo's; a repo that never joins a workspace sees no change of any kind.
- **The project lead (an agent role)**, which coordinates a cross-service feature from a workspace-level worktree: it decides which services are involved, pins the contract, splits work across service leads, tracks progress and drives ordered landing. It does not write service code itself.
- **Service leads (existing per-repo role)**, which build against the pinned contract inside their own repo's conventions, report status to the project lead, and land through their own repo's existing merge gates.

## Outcomes

1. A cross-service feature started with one `start_work` call from the workspace repo produces a project worktree holding a PRD, plan and pinned contract, plus one worktree and lead per involved service on the same branch name — measured by inspecting the resulting worktrees and project-worktree contents after a pilot project starts.
2. Every contract change pinned for a project is additive or backward-compatible and reviewed as an approved workflow doc before any service worktree opens against it — measured by auditing contract.md approvals against the services' diffs in the pilot's first three projects.
3. A pilot project's PRs land in the declared providers-first order through each service's own existing merge gates, and a failing step holds the remaining order and reports rather than letting a later consumer merge ahead of a failed provider — measured by exercising at least one induced failure during the pilot and confirming the hold and resume behavior.
4. For a repo that never joins a workspace, `configure`, `start_work`, `feature-start`, kickoff, wrapup, `report_to`, ports and the merge queue behave identically before and after this feature ships — measured by running the existing single-repo test suite unchanged. For a repo that joins a workspace (has a link file), every one of those stays identical except that its worktree ports resolve from the workspace db instead of its own store — measured by running the same suite against a member repo with ports assertions updated to expect workspace-scoped allocation, and nothing else changing.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Detect services and commit the workspace repo | Workspace | Teams; service owners | — | — |
| F2 | Workspace-wide state store | Workspace | Project lead; service leads | F1 | — |
| F3 | Project start from the workspace | Project | Teams; project lead | F2 | — |
| F4 | Pinned contract doc | Project | Project lead; service leads | F3 | — |
| F5 | Workspace-wide controller cap | Runtime | Project lead; service leads | F2 | — |
| F6 | Workspace-wide ports | Runtime | Service leads | F2 | — |
| F7 | Per-service worktrees on a shared branch | Project | Project lead; service leads | F3, F4, F5, F6 | — |
| F8 | Lead coordination | Project | Project lead; service leads | F2, F7 | — |
| F9 | Providers-first ordered landing | Landing | Project lead; service leads | F4, F7, F8 | — |
| F10 | Workspace tracker epic | Tracking | Teams; service leads | F4 | — |
| F11 | Project-aware kickoff and wrapup | Session | Teams; project lead | F1 | — |

### F1. Detect services and commit the workspace repo

As a team running `/maestro:configure` from a shared directory of service repos, I want setup to detect the service repos and commit a workspace repo that lists them, so the workspace knows which services exist and in what order they depend on each other without hand-written YAML.

- Given a shared directory contains subdirectories that are git repos with their own `.maestro/config.yml`, When setup scans that directory, Then it lists each as a detected service with its relative path and proposes a dependency order inferred from signals such as shared package dependencies or OpenAPI/proto client references, for the user to confirm or edit before anything is written. A subdirectory that is not a git repo, and the shared directory itself, are never proposed as a service.
- Given the user confirms the proposed services and order, When setup commits the workspace, Then it reuses an existing git repo at the shared directory root if one is there, or runs `git init` there if not; before the first commit it adds every confirmed service's relative path to that repo's `.gitignore`; then it writes `.maestro/workspace.yml` (services, their paths resolved relative to the workspace repo's own main checkout, the confirmed dependency order, and `controller_cap` defaulted to 5 and editable) and commits it. It also writes a small link file into each confirmed service's own `.maestro/` pointing at the workspace repo's absolute path.
- Given a subdirectory is a git repo without a `.maestro/config.yml`, When setup detects it, Then it offers to configure that repo; if the user declines, setup excludes it from the workspace and it cannot join a project until configured and re-detected, and it receives no link file.
- Given detection runs again after services are added or removed from the shared directory, When the user re-runs setup, Then it diffs against the existing `workspace.yml`, proposes additions and removals, and leaves the user's prior confirmed dependency order intact for services that still exist.
- Given a repo's `.maestro/` has no link file to a workspace, When any existing single-repo command runs in it, Then its config loading, store and tracker resolve exactly as before this feature, with no workspace lookup attempted (ports are covered by F6).

### F2. Workspace-wide state store

As the project lead, I want one authoritative store for workspace-wide state, so the controller cap, cross-service ports, the project registry and workspace task trees have a single source instead of being guessed from N per-repo stores.

- Given the workspace repo is committed (F1), When setup finishes, Then it creates a `node:sqlite` store at `<workspace repo>/.maestro/maestro.db`, built from its own migration list that is wholly separate from `src/store/migrations.ts`, so no workspace-only table ever appears in a service repo's own store and no service-only table ever appears here.
- Given this store exists, When it is first created, Then it has tables for the project registry (one row per started project: branch, involved services, dependency-order snapshot, contract link, landing cursor), controller slots (one row per active workspace controller: checkout, role, project id, state), ports (keyed by repo, branch and service), and workspace task trees.
- Given a service repo carries a link file written by F1, When any workspace-aware tool in that repo needs workspace state, Then it opens the workspace store at the linked path; given a repo carries no link file, Then every workspace-aware tool treats that repo as not part of any workspace and falls back to its own local, single-repo behavior with no error.
- Given the Claude Code MCP daemon already resolves tools against the caller's own repo today, When this store ships, Then the daemon's project-context resolution is left exactly as is; workspace-aware tools open the workspace store as an additional lookup, not a retargeting of the daemon.

### F3. Project start from the workspace

As a team member, I want one `start_work` call from the workspace repo to start a cross-service project, so I get a project worktree, a project lead, and a project row in the workspace store without manually wiring repos together.

- Given the user runs `start_work` from the workspace repo with a project description, When it starts, Then Maestro creates a project worktree on a new branch inside the workspace repo, inserts a new project-registry row in the workspace store (F2) with that branch name and no services yet, and spawns a project lead controller session in that worktree.
- Given the project lead session starts, When it begins work, Then it writes a PRD and plan into the project worktree and proposes which workspace services are involved, drawing its candidate set from `workspace.yml`'s declared services (F1), and records the proposal on the project-registry row; this proposal step is testable with a fake project lead that returns a scripted service list against a fixture workspace store.
- Given the project lead has not yet pinned a contract, When it has only proposed services, Then no service worktree opens yet — pinning the contract (F4) is its first deliverable, and per-service worktrees (F7) open only after the contract's `**Status:**` is `Approved`.
- Given `/maestro:feature-start` (not `start_work`) is run from inside the workspace repo, When it starts, Then it starts an ordinary single-repo feature in the workspace repo itself and does not open a project; `start_work` is the only project entry point.
- Given `start_work` is run from inside a service repo directly rather than from the workspace repo, When it starts, Then it starts a normal single-repo feature exactly as today, with no project worktree, no project lead, and no workspace-store row created.

### F4. Pinned contract doc

As the project lead, I want to pin a `contract.md` plus native spec files as the project's first deliverable and have it formally approved, so every service builds against one agreed, reviewed contract instead of diverging.

- Given the project lead has proposed which services are involved, When it drafts the contract, Then it writes `contract.md` in the project worktree with `**Status:** Draft`, summarizing each cross-service change (provider, consumers, compatibility) and linking native spec files (OpenAPI, proto, JSON Schema, SQL, etc.) committed alongside it in the workspace repo.
- Given a drafted contract is ready, When a human reviews it, Then approval is recorded by changing `contract.md`'s status line to `**Status:** Approved`, using the same approval convention other Maestro workflow docs use; there is no automated drift check in this version.
- Given F7 is about to open a service worktree for a project, When it checks the project's contract, Then it refuses to open any service worktree while `contract.md` is anything other than `**Status:** Approved`, and reports that refusal rather than opening worktrees against an unreviewed contract.
- Given an approved contract later needs a change, When the project lead evaluates it, Then it accepts the change only if it is additive or backward-compatible for services that already started against the prior version; a breaking change requires a new contract revision, moves the status back to `Draft` pending re-approval, and is flagged to the human rather than silently applied.
- Given the contract declares a dependency order for this project that narrows the workspace's declared order (F1), When ordered landing runs (F9), Then it follows the contract's order for this project, not the workspace default.

### F5. Workspace-wide controller cap

As an operator, I want every workspace controller to count against one configured cap, with the project lead exempt and service leads queued providers-first when the cap is reached, so a cross-service project cannot silently run more controllers than the team intended.

- Given `workspace.yml` declares `controller_cap` (default 5, editable by the team), When any controller — project or not — starts in a member repo, Then it claims a controller slot row in the workspace store (F2) recording its checkout, role, project id (or none) and state, and the workspace rejects a new claim once active slots reach `controller_cap`; this is testable against a fixture workspace store with fake claim/release calls and no real model CLI.
- Given the project lead coordinates but does not write service code, When it starts or stays running, Then it claims no controller slot and is never counted toward `controller_cap`.
- Given the cap is reached while a project still has services waiting to start their lead, When the project lead requests the next service-lead dispatch, Then it queues the remaining services providers-first per the contract's dependency order (F4), so a blocked provider is never queued behind a consumer that cannot build yet anyway.
- Given `~/.maestro/leases.db` already enforces its own separate machine-wide concurrency threshold (`src/lease/db.ts`, `src/lease/gate.ts`), When this cap ships, Then it adds and changes nothing in `leases.db` or its `lease_meta`; the workspace controller cap and the CPU lease gate remain two independent mechanisms that a controller satisfies separately.

### F6. Workspace-wide ports

As a service lead whose repo has joined a workspace, I want my worktree's ports to come from the workspace's shared pool, so ports never collide with another project, another branch, or another service in the same workspace, whether or not my work is part of a project.

- Given a service repo carries a link file (F1), When any worktree in that repo (project or ordinary single-service work) requests ports, Then allocation is keyed by repo, branch and service in the ports table of the workspace store (F2), guaranteeing uniqueness across branches and across projects in that workspace, not only within one project.
- Given a service repo carries no link file, When its worktree requests ports, Then allocation behaves exactly as today, resolved against that repo's own store with no workspace lookup.
- Given two services are both involved in the same project, When one calls the existing ports tool to reach the other, Then it can discover the other's allocated port for the same branch through the workspace store, scoped to services in that same project; a service outside the project cannot be discovered this way even if it shares the workspace.
- Given a link file points at a workspace path that no longer exists, When a worktree in that repo requests ports, Then it falls back to its own local, per-repo allocation and warns that the linked workspace is missing, rather than failing the request.

### F7. Per-service worktrees on a shared branch

As the project lead, I want a worktree and lead opened in every service the approved contract involves, on the same branch name, so each service builds its slice in its own conventions without a human doing it by hand.

- Given a project's contract is `Approved` (F4) and names the involved services and a branch name, When the project lead opens service worktrees, Then for each service it runs that service's own existing CLI in that service's main checkout (the MCP daemon is bound to the caller's own repo, so the project lead cannot do this through MCP) to create a worktree on that exact branch name and start that repo's own lead in it.
- Given a service lead's worktree starts this way, When its start prompt is composed, Then it carries the absolute path to `contract.md`, the branch name, the workspace root, the project id, the project lead's `ListAgents` name, this service's subtree id in the workspace task tree (F8), and an explicit instruction not to enqueue for landing until told to by the project lead.
- Given a target service repo already has a worktree or local branch with that exact name, When the project lead attempts to open it, Then it fails fast for that service only, reports the collision (the existing worktree or branch path) to the human through lead coordination (F8), and does not rename or force anything; the human resolves the collision before the project lead retries that service.
- Given all involved services opened successfully, When the project lead reports status, Then it lists one worktree-and-lead pair per involved service, claiming controller slots and ports exactly as F5 and F6 describe for any member-repo worktree.
- Given a single-service repo opens a worktree for ordinary work with no project involved, When that worktree and lead start, Then it behaves exactly as it does today, with no shared-branch-across-repos concept applied.

### F8. Lead coordination

As the project lead, I want a workspace task tree with one subtree per service, kept current by gated status messages from each service lead, so I can track progress without polling every repo by hand.

- Given a project is started, When the project lead builds its plan, Then it writes a workspace task tree (in the workspace store, F2) with one subtree per involved service, each task scoped to that service's slice of the contract; writing to this tree is restricted to the project lead and the service leads listed on that project's registry row.
- Given a service lead reaches a coordination gate (contract acknowledged, its PR green, or its PR merged), When it reports, Then it updates its own subtree's task row in the workspace store — a durable write that does not depend on any session being reachable — and, best-effort, sends the project lead a `SendMessage` naming the gate reached; `SendMessage` and `ListAgents` already work across repos at the Claude Code session level, so no new cross-repo relay or (repo path, run id) routing is introduced.
- Given the project lead's `ListAgents` name has gone stale (its session restarted or renamed) and a `SendMessage` to it fails, When a service lead needs to notify it, Then the task-row update in the workspace store still reflects the gate, and the service lead (or the project lead polling the tree) can recover the project lead's current session from the project-worktree session recorded on the project-registry row (F2) rather than from the stale name.
- Given an in-repo service lead uses its own repo's ordinary `report_to` for anything local to that repo, When that happens, Then it never reads or writes the workspace store; `report_to` inside one repo stays exactly as it is today.

### F9. Providers-first ordered landing

As the project lead, I want the project's PRs to land through each repo's own merge queue in the contract's declared order, holding the rest and reporting on failure, so main never breaks between a provider and consumer merge.

- Given a project's registry row (F2) carries a landing cursor initialized to the first entry in the contract's providers-first order (F4), When every involved service has a green PR, Then the project lead messages one service lead at a time, in cursor order, telling it to land; that service lead calls its own repo's `merge_queue_enqueue` and `merge_queue_wait` locally and reports the terminal state back to the project lead. No cross-repo queue entry or dependency edge is created; an entry already queued in that repo's own FIFO still runs and may batch with the project's PR exactly as it would outside a project.
- Given a service lead reports `merged`, When the project lead records it, Then it advances the landing cursor to the next entry and messages the next service lead to land; the cursor only advances on `merged`.
- Given a service lead reports a bounce (failed merge or failed gate) instead of `merged`, When the project lead records it, Then the cursor stays on that entry, the project lead does not message any later entry, and it reports the failure and the held order to the human via lead coordination (F8).
- Given a held project is fixed and its service lead re-enqueues and reports `merged`, When the project lead records it, Then it resumes messaging from the next entry after the cursor, skipping entries the cursor already shows as merged rather than re-landing them.
- Given the existing pull-request skill runs inside a service worktree that is part of a project, When it finishes a PR for that service, Then it does not auto-enqueue that PR for merge; it waits for the project lead's land message (F7's start prompt sets this expectation), and only an ordinary (non-project) PR auto-enqueues as it does today.

### F10. Workspace tracker epic

As a team, I want one epic for the project and one linked issue per service once the contract is pinned, so the project's scope is visible from the workspace down to each repo's own backlog.

- Given a project's contract is drafted (F4), When the project lead files tracking, Then it first checks whether the workspace repo's own tracker resolves (`trackerFor` needs either `issue_tracker.repo` configured or a GitHub `origin` remote on the workspace repo, `src/tracker/select.ts:9-33`); if it does, it creates one epic there describing the project and listing its involved services. If it does not resolve, the project lead skips filing an epic and the project continues unaffected.
- Given a service is involved in the project, When its work is scoped, Then a task issue is filed in that service's own tracker (its own repo), and both issues cross-reference each other by URL in their bodies — since GitHub has no native parent-child link across two different repos, the workspace epic's body lists each service issue's URL and each service issue's body links back to the workspace epic's URL.
- Given the project's epic or a service issue changes state, When `issue_update` is used by the owning lead, Then only that lead's own repo's issue state is updated directly; cross-repo state is inferred from reading the linked issue, not synchronized automatically.

### F11. Project-aware kickoff and wrapup

As a team member, I want kickoff and wrapup run from the workspace repo to cover every member service as one unit, so I don't run them N times by hand.

- Given the workspace repo has no open project, When kickoff or wrapup is run from it, Then Maestro calls each member repo's (one with a link file back to this workspace) own existing kickoff/wrapup once and returns one combined report, with no project section.
- Given the workspace repo has one open project, When kickoff or wrapup is run from it, Then the combined report adds one project section covering the project worktree plus each of its service worktrees, in addition to the per-member-repo calls above.
- Given one member repo's own kickoff or wrapup step fails during this combined run, When the report is produced, Then it names that repo as failed and does not report the overall run as fully done.
- Given kickoff or wrapup is run directly inside one service repo (not from the workspace), When it runs, Then it behaves exactly as it does today, with no project-awareness applied.

## Supporting tasks

- **Multi-repo temp-git fixture (dev-owned, before F1/F2/F7 tests):** a reusable test fixture that builds temporary git repos representing a workspace with configured and unconfigured service directories, planted package and OpenAPI dependency edges for order inference, and a pre-existing branch to exercise the F7 collision case — no network access and no real model CLI or cmux session.
- **Fakes for lead, tracker and per-repo merge queue (dev-owned, before F3/F7/F9/F10 implementation):** injectable fakes for project-lead decisions, tracker responses, and per-repo merge-queue state, so coordination and landing tests exercise real control flow against the workspace store without starting a real model CLI or cmux session.
- **`docs/setup.md` workspace section (tech-writer-owned):** document workspace detection and confirmation, `workspace.yml`'s fields including `controller_cap`, the per-service link file, and what a missing or stale link file does.
- **Plugin skill updates (dev-owned):** `/maestro:configure` proposes a workspace when it detects sibling service repos; `start_work` is documented as the project entry point; `/maestro:feature-start` is documented as staying single-repo everywhere, including inside a project's service worktree, where it reports gates to the project lead instead of landing directly; `/maestro:pull-request` is updated to hold enqueue for a service PR that belongs to an open project; kickoff and wrapup skills gain the workspace-wide combined-report behavior from F11.

## Out of scope

- **A virtual monorepo abstraction.** Services stay separate git repos and checkouts; this feature coordinates across them rather than merging them into one view.
- **A full release train with rollback.** Ordered landing holds and reports on failure; it does not roll back already-merged entries across repos.
- **Automated contract drift checking.** Contract review is human-gated in this version; automated checking is a candidate for a later iteration.
- **A project dashboard page.** Status is read through the workspace task tree, tracker epic and existing `maestro status`/`costs` tooling, not a new UI.
- **Multi-machine or multi-person ownership of one project.** One project has one human owner; multi-person coordination on shared design content is `team-design-room`'s scope, not this feature's.
- **Repos outside the shared workspace directory.** A project only spans services already detected into the workspace; adding an arbitrary outside repo to a project is not supported.
- **Atomic merges across repos.** Landing is ordered and sequential through each repo's own gates, never transactional across repos.
- **Any change to a non-member repo's behavior, and any change beyond ports for a member repo's behavior.** A repo without a workspace link file behaves identically before and after this feature in every respect; a repo with a link file behaves identically except that its worktree ports resolve from the workspace db instead of its own store (Outcome 4).

## Risks and open questions

- **Dependency-order inference quality (F1) is unverified.** Setup proposes an order from signals like shared package dependencies and OpenAPI/proto client references, but this PRD has not validated how reliable that inference is across real workspaces; the user always confirms or edits it, so a wrong proposal is correctable, not silently acted on.
- **Enforcement of "additive or backward-compatible" (F4) is manual.** There is no automated compatibility check in this version; a human approving the contract is the only gate. A reviewer could approve a breaking change by mistake, which is the same risk automated contract-drift checking (explicitly out of scope here) would address later.
- **Branch-name collision handling (F7) is fail-fast, not automatic.** Choosing not to auto-rename on collision keeps this version simple and avoids surprising a service owner with a branch they didn't expect, but it means a project can stall on one service's naming conflict until a human intervenes. If this proves disruptive in practice, an auto-suffix convention could be proposed as a follow-up.
- **Nested or overlapping shared directories are undefined.** Workspace detection (F1) runs against the one directory explicitly passed to `/maestro:configure`; this PRD does not define behavior if two configured workspaces' directories overlap or nest, and recommends treating that as unsupported until a real case appears.
- **Stale project-lead session name.** A service lead's `SendMessage` to the project lead can fail if its `ListAgents` name changed (F8). The recorded fallback is the project-worktree session on the project-registry row, but how reliably that session can always be re-identified across a restart needs confirmation during build.
- **Member repo cloned elsewhere without its workspace.** If a member repo is copied or re-cloned somewhere its link file's recorded workspace path no longer resolves (F6), it falls back to local, per-repo behavior and warns; whether that warning is loud enough in practice, versus silently degrading to single-repo ports, should be checked in the pilot.
