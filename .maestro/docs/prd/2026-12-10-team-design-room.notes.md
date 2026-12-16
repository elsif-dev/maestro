# Team design room — PRD discovery notes

Source: approved concept `.maestro/runs/ideas/2026-12-10-team-design-room.md` and interview decisions supplied in the brief. Codebase observations were checked against this worktree at base `95ca811`.

## Concept (from maestro:idea)
**Pitch:** Team mode connects several people's Maestros to a shared, self-hosted server, so every member's agents work from one living architecture and one decision ledger: decide something on one machine, and every agent on every machine already knows.

### Problem
When two or more people design an architecture with agents, each person's Maestro works in isolation. Three pains follow:
- **Context drift.** Each member's agents build their own picture of the design, and the pictures diverge until someone reconciles them by hand.
- **Humans as the message bus.** People copy decisions, docs and questions between their sessions and their teammates'.
- **No shared decision point.** There is nowhere to make, record and gate a design decision together, so agents act on half-agreed choices.

### Who it's for
Small teams of 3–6 people. Each runs Maestro on their own machine, with their own runtimes and subscriptions, and they co-design one product's architecture. Members trust each other with design content, not with running commands on each other's machines. They are usually online at overlapping times.

### The idea
A new Maestro **team mode**:
- **Team server.** One member runs a headless server. The server only coordinates; it never runs models.
- **Keypair auth.** Each machine is configured with its own keypair. The server keeps an allowlist of member public keys.
- **Maestro skill and MCP tools.** These connect a member's Maestro to the server.

The server hosts two things:
- **Decision ledger.** An append-only record of design decisions and open questions. Every member's agents load the current decisions into their context automatically.
- **Design room.** A shared, versioned set of architecture docs (PRD, ADRs, design docs). Any member's agents propose edits as changesets, and a human accepts or rejects each one.

Code still flows through git as today. Team mode shares design work, not files or code.

### What makes it remarkable
**"My agent already knew."** A decision accepted on one machine is cited, unprompted, by a teammate's agent in a different session minutes later. Context drift visibly disappears.

### Smallest valuable version
- One self-hosted headless team server, run by one member.
- Per-machine keypairs and a server-side allowlist of public keys.
- The decision ledger: append-only decisions and open questions.
- The design room: a few Markdown docs, edited through changesets that a human accepts.
- A Maestro skill and MCP tools to connect, propose, accept and sync.
- Agents load the current decisions into their context automatically.

### Outcomes
- Every member's agents work from the same current decisions, with no manual relaying.
- Every design decision is recorded once, with who made it and why.
- Conflicting agent edits to the design surface as changesets for humans to resolve, instead of diverging silently.

### Not doing
- Remote dispatch of agent work onto teammates' machines.
- Live co-editing of docs.
- Sharing code or git through the server.
- A hosted or multi-tenant SaaS.
- Routing questions to the owner of an area (candidate for P2).
- Adversarial design duels.
- A web UI beyond the existing page viewer.

### Directions considered
- **Federated crew** (dispatch teammates' roles across machines): bigger trust, budget and security surface. Deferred; it doesn't address context drift by itself.
- **Design duel** (competing architectures, judged): novel, but adversarial rather than collaborative. Not the core pain.
- **Pair-architect sessions** (live joint session around one architect agent): requires everyone online at once and live sync. Too heavy for a first version.
- **Ledger only**: considered as a smaller MVP. Rejected because the shared design docs are needed for real co-design.

### Risks
1. **Security of the shared server.** Keypair auth, key revocation and transport are easy to get subtly wrong. A leaked key exposes the whole team's design.
2. **Conflicting changesets.** Concurrent agent edits to the same doc could make merging a hard problem of its own.
3. **Ledger bloat or staleness.** A large ledger costs tokens in every agent's context. A lagging one breaks "my agent already knew."

### Settled vs. open for P1
**Settled:**
- Self-hosted headless server that only coordinates.
- Keypair auth with an allowlist, configured per machine.
- First audience: small teams of 3–6.
- Design room plus decision ledger as the core.
- Human acceptance of changesets.
- Code stays in git.
- No remote dispatch in the MVP.
- The "my agent already knew" propagation is the headline outcome.

**Open:**
- Server deployment and transport (TLS, NAT and reachability).
- Key enrollment and revocation flow.
- Changeset granularity and conflict model.
- How the ledger is summarized or scoped to keep agent context small.
- Offline and reconnect behaviour.
- How team docs relate to the repo's `.maestro/docs/`.
- Roles and permissions within a team: who may accept changesets.

## Interview answers (2026-12-10)

- **Transport and deployment:** The server speaks plain HTTP behind the operator's own TLS, such as a reverse proxy or Tailscale (“HTTPS, bring your own”). Maestro documents setups; it does no NAT traversal.
- **Key enrollment and revocation:** An admin CLI edits the allowlist. A member runs a command such as `maestro team key` to print the machine's public key and sends it out of band; the operator adds or removes it with a CLI. Revocation applies on the next request. No invite tokens in the MVP.
- **Changesets and conflicts:** Changesets replace a whole document and carry a base version. Accept only if that document remains at the base version; otherwise mark the changeset stale so the proposer's agent can rebase and propose again.
- **Ledger context:** Agents auto-load a short, token-budgeted digest of active decisions (one line each, dropping superseded decisions) and open questions. They fetch full entries through an MCP tool when needed.
- **Offline and reconnect:** Reads use cached content; writes queue locally. Agents use the last synced digest and docs, marked stale with their age. Proposals and new decisions send on reconnect.
- **Team docs and repository docs:** The server is the source of truth for team docs. Members may mirror accepted versions read-only into `.maestro/docs/team/` for git history. Repository feature docs continue as today.
- **Permissions:** Human members are equal: any human may accept a changeset or record a decision, except a human cannot accept a changeset proposed by their own machine. Agents may propose changesets and raise questions, but cannot accept or decide. The operator role only manages keys.

## Codebase facts

- No network-facing team server, TLS, or cross-machine code exists in `src/`. `maestro mcp` listens on loopback HTTP by default (`src/mcp/daemon.ts:442-475`); daemon hook authorization checks the local process/socket peer via `/proc/net/tcp` (`src/mcp/daemon.ts:27-80`). The plugin sends `MAESTRO_MCP_CALLER` bearer auth for `/hooks/lease` and `/hooks/inbox-pending` (`plugin/hooks/hooks.json:3-5`). `maestro serve` checks loopback Host values (`src/serve/server.ts:471-479`).
- The store is `node:sqlite` `DatabaseSync` (`src/store/sqlite.ts`) with append-only migrations (`src/store/migrations.ts`); each checkout uses `.maestro/maestro.db`. The lease database is machine-local (`src/lease/db.ts:48-65`). There is no replication or remote store.
- Role prompt files are resolved at config load (`src/config/load.ts:71-79,254`; schema `src/config/schema.ts:205-208`). Claude plugin hooks route lifecycle events to the local daemon (`plugin/hooks/hooks.json`, `src/mcp/hook-routes.ts`); SessionStart currently runs `maestro configure check --hook`, a possible decision-injection slot. No equivalent Codex or OpenCode context hook was found (`src/runtimes/claude.ts:70`, `src/runtimes/opencode.ts:39`, `src/runtimes/opencode-plugin/`).
- Feature approval is a git commit plus content hash (`src/feature/gate-doc.ts`); approval records gate events in the local store (`src/feature/approve.ts:41,54-60`, `src/feature/doc.ts`, `src/feature/stage.ts:68`). This is the nearest existing human-acceptance pattern, but it is local and git-backed.
- Top-level `ConfigSchema` has no team/server key (`src/config/schema.ts:322-348`). New configuration would fit there. Only `src/config/` and `src/runner/` read `process.env`.
- Current crypto usage includes `createHash`, `createHmac`, `randomBytes`, and `randomUUID`; there is no keypair implementation. Node's `node:crypto` Ed25519 sign/verify can avoid new dependencies.
- Runtime dependencies are `yaml`, `zod`, and `@modelcontextprotocol/server`; there are no native modules (`package.json:27-35`, `AGENTS.md:10-12`). The transport therefore needs Node HTTP/HTTPS and crypto APIs.

## Open for draft

- Define how a machine key identifies a human when multiple people or agents use one machine; this affects the rule against self-acceptance.
- Choose how decision digests enter context across Claude, Codex, and OpenCode; only Claude's local hook path exists today.
- Define server/store durability and backup expectations for the authoritative team ledger and docs.

## Revision 2026-12-16: Slack pivot

### What changed and why
User-directed pivot: drop the self-hosted headless team server (old F1) and per-machine Ed25519 keypair auth/allowlist. Maestro-to-Maestro communication uses the Slack MCP and a dedicated maestro Slack channel, configured per project and active only when team mode is enabled. Product core is kept: decision ledger, design-room changesets with human acceptance, and the "my agent already knew" outcome.

### Interview answers (2026-12-16)
- Storage: The decision ledger lives in Slack as structured messages in the configured maestro channel (one message per ledger event: decision, open question, answer, supersede). Design-room docs (PRD, ADRs, design notes) live in git under `.maestro/docs/team/`; git is their source of truth. Changesets are proposed and accepted in Slack and land in the repo by commit, so git's base check catches stale edits. The old read-only repository mirror (F10) is obsolete because the repo is now authoritative for docs.
- Config and enablement: A `team:` block in the committed `.maestro/config.yml`, with `enabled: false` by default and `slack.channel` (channel id plus a display name). Committed config means the whole team shares one channel. When disabled, Maestro makes no Slack calls and installs no team hooks, digest injection, or team tools.
- Identity (settles #459): Members are Slack users. Agent posts carry a visible agent marker. Decisions and changeset acceptances count only when a human performs them in the Slack client (reaction or thread reply) as a Slack user; acceptance must come from a Slack user other than the proposer. Remaining documented risk: the Slack MCP acts as the signed-in Slack user, so an agent holding Slack write tools could forge a human action; Maestro's team skill and tools never instruct or expose agent decide/accept, but this is not a cryptographic boundary. #459 is closed as settled with this risk recorded.
- Slack seam: Agents call their own Slack MCP tools under the team skill's instructions. Maestro's own MCP tools format and parse ledger/changeset posts and keep the local digest cache. Maestro holds no Slack credentials, adds no MCP client or other dependency. The Claude SessionStart hook serves the digest from the local cache; any agent's sync refreshes it.
- Slack unavailable (offline, auth expired, Slack MCP not installed): Reads use the last synced digest marked stale with its age, or "unavailable" when no cache exists. Writes (proposals, questions, decisions) fail with a clear error and are not queued. The old queued-offline-writes feature (F9) is dropped, because Slack has no request-id dedupe to make retries safe.
- Rate limits: Incremental, throttled sync. Each checkout reads only messages newer than its last synced Slack timestamp, with at most one sync per minute shared by all local sessions in that checkout; a fresher cache skips the sync. On a rate-limit error, back off (honour Retry-After when given) and serve the stale cache. Posts are one message per ledger event.
- Changeset acceptance flow: A proposal posts the full proposed document plus the base git blob sha of `.maestro/docs/team/<doc>`. After a human accepts in Slack, the accepting member's Maestro checks that the default branch still has that base blob; if so it opens a small docs PR through the usual pull-request flow; if the default branch moved, it marks the proposal stale in the Slack thread so the proposer can rebase and propose again. Branch protection and git history stay intact.

### Consequences for the approved PRD (for the draft)
- Removed: old F1 (team server and machine access), keypair parts of F2, F9 (queued offline writes), F10 (read-only mirror), supporting tasks #458 deployment guide for the server (rewrite as Slack setup guide instead), #460 fake team-server harness (rewrite as fake Slack MCP / fixture harness), #461 server backup/restore drill (obsolete: Slack retention and git hold the data).
- Outcome 4 (server restart/restore drill) no longer applies; durability now rests on Slack workspace retention for the ledger and git for docs. Slack message edits/deletes and workspace retention policy are new risks (ledger is no longer server-enforced append-only).
- Outcome 1's five-minute propagation now depends on agent-driven sync, since the hook reads only the cache.
- Codebase facts from the original notes about the loopback daemon, SessionStart hook seam, role prompt seam for Codex/OpenCode, node:sqlite store and append-only migrations, and ConfigSchema having no team key still apply.

### Open for draft
- Exact Slack message format (machine-parseable marker for ledger events and agent tag) and how the parser tolerates edited or deleted messages.
- Which Slack MCP tools the skill relies on (read history since ts, post message, read thread replies/reactions), and how the team skill detects that the Slack MCP is missing.
- Whether Codex and OpenCode sessions have Slack MCP access in the member's setup; if not, they read the shared cache only.
