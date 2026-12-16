# Multi-service projects — PRD discovery notes

Source: approved concept `.maestro/runs/ideas/2026-12-16-multi-service-projects.md` (from `maestro:idea`) and interview decisions supplied in the brief (answered 2026-12-16). Codebase observations were checked against this worktree at base `2107f51`. There is no UX doc for this slug.

## Concept (from maestro:idea)
**Pitch:** Maestro works in service-heavy, multi-repo workspaces as well as monorepos. One command starts a cross-service feature: a project lead pins the contract, opens a worktree and lead in every service involved, and lands the PRs in dependency order.

### Problem
Maestro assumes a single repo (a monorepo). In service-per-repo architectures, a feature that spans several services breaks down three ways:
- **Contract drift.** An API, event or schema contract changes in one repo while the others build against a stale picture of it.
- **Merge ordering.** PRs across repos must land provider before consumer, and nothing coordinates that, so main breaks between merges.
- **No single owner.** Each repo's session sees only its slice, and a human stitches the plan, progress and testing together.

### Who it's for
Small product teams with 5–20 service repos, cloned side by side into a shared directory (e.g. `~/Code/platform/{api,worker,web,...}`). Several people may own different services.

### The idea
- **Workspace detection.** Setup (`/maestro:configure`) detects a shared directory of service repos and writes a workspace config listing services, paths and dependency order. Each service keeps its own `.maestro/config.yml` (roles, tests, CI).
- **Service leads.** Each service repo has its own lead, which knows that repo's conventions. Single-service work stays exactly as today.
- **Projects.** A cross-service feature starts as a **project** from the top level:
  - A **project worktree** (in a small workspace repo) holds the project's PRD, plan and **pinned contract**: the API, event and schema changes the services agree on.
  - The **project lead** coordinates and doesn't write service code. It decides which services are involved, splits the work and tracks progress.
  - Each involved service gets a worktree on the **same branch name**, with its own worktree lead, and builds against the pinned contract.
- **Contract-first.** Pinning the contract is the project lead's first deliverable. The contract also sets the merge order: providers land before consumers.
- **Ordered landing.** The project lead merges the project's PRs as an ordered set, providers first, through each repo's own merge gates. If a step fails, it holds the rest and reports.

### What makes it remarkable
**"One command, N repos, one feature."** A single `/maestro:feature-start` pins the contract, opens worktrees and leads in every service involved, and later lands the PRs in the right order. Main never breaks in between.

### Smallest valuable version
- Workspace detection at setup, and a workspace config (services, paths, dependency order).
- Starting a project creates a project worktree with its PRD, plan and pinned contract doc.
- Per-service worktrees on the same branch name, each with its own lead.
- A contract review before merge (no automated drift checks yet).
- Providers-first ordered landing through each repo's merge gates, holding the rest on failure.
- Service leads persist per repo and handle single-service work as today.

### Outcomes
- A cross-service feature is planned, built and landed as one project with one owner.
- Services build against one agreed contract instead of diverging.
- Merges across repos land in dependency order without breaking main between them.
- Maestro is usable in multi-repo service shops, not only monorepos.

### Not doing
- A virtual monorepo abstraction.
- A full release train with rollback.
- Automated contract drift checking (candidate for P2).
- A project dashboard page (candidate for P2).
- Multi-machine or multi-person ownership (see team mode, `team-design-room`).
- Repos outside the shared directory.
- Atomic merges across repos.
- Any change to single-repo behaviour.

### Directions considered
- **Lead hierarchy only:** smallest, but leaves merge ordering and contract drift to humans, which are two of the three pains.
- **Release train:** strong on ordering, but rollback across repos is heavy. Ordered landing that holds on failure covers the MVP.
- **Virtual monorepo:** elegant reuse of existing skills, but deep magic with a large blast radius across git and tooling.
- **Project of worktrees without contracts:** chosen as the base structure, with contract-first added to address drift.

### Risks
1. **Lead sprawl and cost.** A project touching N services runs N+1 controllers, which collides with the current five-controller cap and costs tokens and machine resources.
2. **Partial landings.** A provider merges and a later consumer fails, leaving a half-shipped contract on main. Atomicity across repos is impossible, so recovery needs design.
3. **Single-repo assumptions throughout Maestro.** The tracker, merge queue, per-repo `.maestro/` state, ports and `start_work` all assume one repo, and retrofitting them may ripple widely.

### Settled vs. open for P1
**Settled:**
- Services are cloned into a shared directory and detected at setup.
- Each service has its own lead; each worktree has its own lead.
- A project lead sits in a top-level project worktree, coordinates, and doesn't write service code.
- A project uses the same branch name across services.
- The project worktree holds the PRD, plan and pinned contract.
- Contract-first.
- Each service keeps its own config, plus a workspace config with the dependency order.
- Ordered landing, providers first, holding on failure.
- Single-repo behaviour is unchanged.
- Headline outcome: "one command, N repos."

**Open:**
- Is the project worktree's home a workspace git repo, or is it created by setup?
- Workspace config format and location.
- How the dependency order is declared versus inferred.
- Which tracker a project uses (which repo's issues, or a workspace tracker).
- The controller cap rule for projects.
- How the project lead and service leads communicate (messaging, task trees).
- Contract doc format.
- Recovery for partial landings.
- Ports and services across repos.
- How `start_work`, kickoff and wrapup extend to projects.
- Detection heuristics, and what happens when a repo lacks Maestro config.

## Interview decisions
(resolves the concept's Open list; user answered 2026-12-16)

- **Project home:** a small **workspace git repo** at the shared directory root, created by setup if missing. It holds the workspace config and project worktrees, so projects get branches, PRs and history.
- **Dependency order:** **declared in the workspace config; setup proposes** a draft from obvious signals (shared package deps, OpenAPI/proto clients) and the user confirms. A project's pinned contract may narrow it for that project.
- **Workspace config format/location** (controller default, not separately asked): YAML in the workspace repo's `.maestro/` (e.g. `.maestro/workspace.yml`) listing services, paths and dependency order; each service keeps its own `.maestro/config.yml`.
- **Tracker:** the **project epic lives in the workspace repo's tracker**; each service's work items are filed in that service's own tracker and linked back to the epic.
- **Controller cap:** **one workspace-wide cap across all repos; the project lead is exempt** and queues service leads providers-first when the cap is reached.
- **Partial landings:** **hold, report, fix forward**. Stop landing the rest and tell the user; the failing service lead fixes and re-enqueues, then landing resumes. Contract changes must be additive or backward-compatible so a half-landed state never breaks main.
- **Contract format:** **contract.md plus native spec files**. contract.md summarises each change (provider, consumers, compatibility) and links real spec files (OpenAPI, proto, JSON Schema, SQL) in the workspace repo; it is reviewed and approved as a workflow doc.
- **Repo without Maestro config:** setup **offers to configure it; if declined, it is left out** of the workspace and can't join projects.
- **Lead communication:** **task tree plus messages**. The project lead owns a workspace task tree with one subtree per service; service leads update their tasks and report_to the project lead with SendMessage at gates (contract ack, PR green, merged).
- **Ports:** **workspace-wide allocation** without collisions across all workspace repos; a project's worktrees can discover each other's ports via the ports tool so services run together.
- **Lifecycle:** **project-aware from the workspace**. start_work run from the workspace repo starts a project (project worktree and lead; the lead opens service worktrees named by the contract); kickoff and wrapup span all workspace repos and treat a project as one unit; inside a service repo they behave exactly as today.

## Codebase observations
(from an explorer run at `2107f51`; file refs verified directly in this pass)

- One main checkout == one project today. Config loading resolves a single `mainCheckout` and `ConfigSchema` describes one repo's roles, tiers and services (`src/config/checkout.ts`, `src/config/load.ts:260-308`); there is no parent/workspace config and no multi-repo schema (`src/config/schema.ts`).
- All runtime state is per-repo: the store is `node:sqlite` at `<main>/.maestro/maestro.db` with append-only migrations (`src/store/migrations.ts`), and runs/worktrees live under `<main>/.maestro/runs` and `<main>/.maestro/worktrees/` (`src/dispatch/launch.ts:264`; `src/worktree/worktree.ts:17-20`). There is no replication or cross-repo store.
- The only machine-global (not per-repo) state is the lease database at `~/.maestro/leases.db` (`src/config/home.ts:4-7`), used for the dispatch/controller concurrency gate (`src/lease/db.ts`, `src/lease/gate.ts`, `src/dispatch/launch.ts:334`). The "five-controller cap" referenced in the concept's risks is `leaseCapacity`/`MAESTRO_LEASE_CAPACITY`, an operating-rule threshold on concurrent load, not a hard count enforced independent of config — **confirmed: no code enforces a fixed cap of five**; a workspace-wide cap is new behaviour layered on or alongside this existing lease mechanism.
- Ports are allocated per-repo store in blocks keyed by branch (`src/ports/assign.ts:50-116`; `portsFor` at `src/ports/assign.ts:118-130` resolves against `ctx.cfg.mainCheckout`), not across repos — a project's cross-repo port discovery needs new workspace-level coordination.
- The tracker is one GitHub repo per config: `trackerFor` resolves `cfg.issue_tracker.repo` or the repo's own `origin` remote and returns a single-repo `IssueTracker` (`src/tracker/select.ts:9-33`); there is no mechanism today to link issues across repos or to a workspace-level epic.
- Task trees, inbox and worktree links are all scoped to one repo's store and one `mainCheckout` (`src/worktree/worktree.ts:17-20` for path construction under the main checkout; task-tree and inbox tables live in the same per-repo `maestro.db`).
- Repo rules from `AGENTS.md` still apply to any new workspace-layer code: runtime dependencies stay limited to `yaml`, `zod`, `@modelcontextprotocol/server`; migrations in `src/store/migrations.ts` are append-only; `leases.db` compatibility must not break across branches (per memory `shared-lease-db-compat`).

## Constraints

- Single-repo behaviour must not change: a repo used outside a project continues to work exactly as today (no schema or workflow change for non-project work).
- No atomic merges across repos — landing a project's PRs is ordered and sequential, not transactional.
- No virtual monorepo abstraction; services remain separate git repos and separate checkouts.
- No full release train or rollback mechanism for projects.
- No automated contract drift checking in P1 — contract review is human-gated.
- No project dashboard page in P1.
- No multi-machine or multi-person ownership model (that is `team-design-room`'s scope, not this feature's).
- Repos outside the shared workspace directory are out of scope; a project only spans repos already detected into the workspace.
- New workspace-layer code must keep the existing dependency constraints (`yaml`, `zod`, `@modelcontextprotocol/server` only), append-only migrations, and `leases.db` schema compatibility.

## Non-goals

- Building a new cross-repo merge engine beyond ordered, providers-first landing through each repo's existing merge gates.
- Designing a workspace-wide dashboard or visualization of project state.
- Automating detection or enforcement of contract drift after the contract is pinned.
- Supporting more than one human owner coordinating a project in this iteration.
- Extending projects to repos not cloned inside the shared workspace directory.

## Remaining open for draft

- Where workspace-wide state lives given each repo keeps its own SQLite store: the workspace-wide controller cap, cross-repo port allocation, and the project epic/tracker need either a store in the workspace repo's own `.maestro/`, an extension of the existing per-repo stores, or a new shared mechanism alongside `~/.maestro/leases.db`.
- How a project's ordered, providers-first landing plan is represented and drives each repo's own merge queue (each repo's merge queue today is independent, per-repo, FIFO/batching with no cross-entry dependency edges) — this needs a new coordination layer that calls into each repo's queue in sequence and holds on failure.
- Branch naming and collision handling when the same branch name is created across many service repos at once, including what happens if a service repo already has a worktree or branch with that name.
- How the workspace-wide controller cap interacts with each repo's own concurrency/lease gate, and how a project lead's exemption is distinguished from a service lead's dispatch in the shared lease database.
- Exact shape of the project task tree (one subtree per service) and how report_to/SendMessage gates map onto existing task-tree and inbox primitives, which are currently scoped per repo.
- How setup's workspace detection decides which directories are "service repos" (detection heuristics) versus other unrelated directories in the shared folder.

## Layout revision (user, 2026-12-16, after PRD review)

This section supersedes earlier decisions above where they conflict.

- **Workspace repo**: a top-level git-controlled workspace repo named `<x>-workspace` (supersedes "workspace repo at the shared directory root"). The **PRIME agent** lives at its root as the long-lived **workspace coordinator**: it starts projects with start_work (project worktree + project lead), watches all projects and the controller cap, runs workspace kickoff/wrapup, and is the report_to target for project leads; it writes no service code and makes no per-project plans.
- **Services** live in a git-ignored `services/` directory inside the workspace (supersedes "cloned side by side in a shared directory"). Setup detects every service there (controller default: also allow adding a service by clone URL into services/).
- **Project worktrees** are worktrees of the workspace repo, each with a project lead that coordinates the service leads. They **never merge**: after landing, the worktree is removed and the branch kept/tagged as an archive. Workspace main holds the workspace config and PRIME's state.
- **Docs home**: all architecture, PRD and contract docs live at the workspace level — workspace main's `docs/` by default, or a location configured at setup (prompted). Project docs are committed directly to the docs home via small docs-only commits/PRs; project branches hold only working state (plan, task notes) and are archived unmerged.
- **Ports**: setup detects all services and sets up workspace port management from them (consistent with the earlier "members use workspace ports" decision).
- **Service stacks**: setup detects how to run each service's stack: it inspects docker-compose, Procfile, package.json/Makefile scripts and the existing `services:` block of the service's `.maestro/config.yml`, proposes start/stop/health/ports commands, the user confirms, and the recipe is written to that service's entry in `workspace.yml`. Health checks gate "running".
- **Stack leases**: stacks run **per worktree, on demand** — a service worktree's stack (app plus dependencies such as a DB) starts only when a lead or test needs it, takes a CPU/RSS lease from the existing machine-wide lease gate (`~/.maestro/leases.db`), and stops on release or idle, so N projects × M services never all run at once. Ports come from the workspace allocation.
- Unchanged from before: controller_cap in workspace.yml (default 5, project lead exempt — PRIME is also exempt), contract.md + spec files, hold/report/fix-forward landing, task tree + SendMessage, workspace tracker epic, single-repo behaviour unchanged for non-members.
