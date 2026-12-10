# Team design room
**Status:** Draft

## Problem

Small teams designing one product with agents currently keep separate local pictures of the architecture. Decisions and questions travel through people copying text between sessions. An agent may proceed from an old or half-agreed choice, and competing document edits can diverge without a shared acceptance point. The approved concept and 2026-12-10 interview notes identify these pains; they do not establish a measured baseline for propagation time or drift frequency.

The smallest useful outcome is that a decision recorded by one member appears, with its source, in another member's next agent session, while a shared architecture document can be proposed by an agent and accepted by a different human without silently overwriting a concurrent edit. A ledger alone would leave design documents fragmented.

## Who it serves

- **Human architects and product teammates in groups of 3–6:** agree on decisions, answer open questions, and accept proposed PRD, ADR, and design document revisions without relaying them by hand.
- **Their local coding agents:** read the current shared decisions and documents, raise questions, and propose document changes while working in each member's own runtime and subscription.
- **The member operating the server:** enroll and revoke machines, back up the authoritative data, and keep the service reachable. This operator gains no special design approval power.

Each member trusts teammates with design content, but does not grant them command execution on their machine. Code and repository feature documents continue through git.

## Outcomes

1. In a 3–6 member pilot, at least 90% of decisions recorded while online appear with decision id and sync age in another member's next newly started agent session within five minutes, without manual copying. Measure from server append time to the first successful context load in a different member's session; report missed loads and offline sessions separately.
2. In the pilot, every accepted design-room document version is attributable to one proposing machine and a different accepting human member, and no stale-base proposal overwrites a newer version. Verify by auditing the server event history and exercising a two-proposer collision.
3. In the pilot, at least 80% of decisions used in a subsequent design discussion are cited by ledger id or linked full entry, and every recorded decision has an actor, rationale, and time. Sample the first 20 eligible discussions or all discussions if fewer than 20; this measures shared understanding rather than the number of tools installed.
4. After a server restart and restore of a documented backup, accepted document versions and ledger entries remain readable in order. Verify with a restore drill before the pilot.

These targets are pilot acceptance criteria, not claims about current behavior. Capture a baseline of manual relays and context mismatches in the same pilot before judging reduction. The server coordinates only; it never starts models or dispatches work to member machines.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Team server and machine access | Connection | Operator; human members | — |  |
| F2 | Member connection and identity | Connection | Human members; agents | F1 |  |
| F3 | Shared decision ledger | Decisions | Human members; agents | F2 |  |
| F4 | Claude decision context | Decisions | Agents; human members | F3 |  |
| F5 | Codex and OpenCode decision context | Decisions | Agents; human members | F4 |  |
| F6 | Versioned design-room documents | Design room | Human members; agents | F2 |  |
| F7 | Changeset review and acceptance | Design room | Human members; agents | F6 |  |
| F8 | Offline cache and queued writes | Resilience | Human members; agents | F3, F7 |  |
| F9 | Read-only repository mirror | Resilience | Human members | F6, F7 |  |

### F1. Team server and machine access

As an operator, I want a headless, self-hosted server and an explicit machine allowlist, so only enrolled machines can reach team content and I can revoke access.

- Given an operator starts the server, When it binds its configured address, Then it serves plain HTTP for deployment behind operator-provided HTTPS (for example a reverse proxy or Tailscale) and does not perform NAT traversal or start a model.
- Given a member has generated an Ed25519 keypair, When the operator adds its public key with an admin CLI, Then signed requests from that key are authorized as one named member and requests from unknown keys are rejected. The server rejects replayed or expired signed requests.
- Given the operator removes a key with the admin CLI, When that machine makes its next request, Then the server rejects it, including a request to read cached server content. Existing local copies cannot be recalled.
- Given a server restart, When the store reopens, Then the allowlist, append-only ledger events, and accepted document versions remain in `node:sqlite`. The operator can make and restore a consistent database backup using documented commands, and the restore drill recovers the same event and version ids.

Use Node HTTP and `node:crypto` Ed25519; add no runtime dependency or native module. Server configuration follows the repository rule that only `src/config/` and `src/runner/` read `process.env`. Existing migrations are append-only.

### F2. Member connection and identity

As a member, I want to connect my machine and inspect its identity, so I can join a team without moving my model credentials or confusing my actions with an agent's.

- Given no team key exists on my machine, When I run `maestro team key`, Then Maestro generates one protected local Ed25519 keypair and prints the public key for out-of-band enrollment without printing the private key. Repeated calls show the same public key until I explicitly rotate it.
- Given the operator has enrolled my public key, When I configure the server URL and run a connection check, Then Maestro signs a request and shows the team, member, and last successful sync time. A refused, revoked, or unreachable connection is reported distinctly.
- Given a human uses the human-facing CLI or skill action, When it sends a request, Then it declares actor kind `human` and the server records the enrolled member and machine. Agent MCP tools declare actor kind `agent`; they expose read, propose, and raise-question operations but no decide, accept, or reject operation. The server refuses decision and review operations sent as `agent`.
- Given one machine key is used by several local processes, When the server attributes an action, Then it attributes it to that one enrolled member and machine, never to an unverified individual local user. The member is responsible for private-key custody and for human confirmation at the local CLI.

**Assumption:** A member machine represents one accountable human. Actor kind plus a human-facing confirmation flow separates normal agent and human operations, but a process with unrestricted access to the machine key can impersonate a human request. The security boundary and any stronger proof of human presence remain an explicit risk below.

### F3. Shared decision ledger

As a human member, I want one append-only record of decisions and open questions, so the team can see what is settled, why, and what still needs an answer.

- Given a human submits a decision through the human CLI or skill, When the server appends it, Then it stores an immutable id, time, member, rationale, decision text, and any superseded decision ids; earlier entries remain readable.
- Given an agent raises an open question, When the server appends it, Then it stores the question, source machine and actor kind as an event that any member can read. An agent request to decide or close it is rejected.
- Given a human answers or supersedes an entry, When the server records that action, Then it appends a new event and derives current state without rewriting prior events. The server exposes current decisions, open questions, and full history through authenticated reads and MCP tools.

### F4. Claude decision context

As a member using Claude Code, I want my new agent sessions to receive current decisions automatically, so I can work from the team's shared design without pasting a digest.

- Given the machine is connected, When a Claude session starts, Then its SessionStart hook loads a bounded digest of active decisions and open questions, with ledger ids and sync time, before the agent works. Superseded decisions are omitted from the active digest; full entries remain fetchable by MCP tool.
- Given the digest exceeds its documented token budget, When it is built, Then it truncates deterministically with an explicit omitted-count marker and preserves a way to fetch full entries. It never silently presents an incomplete list as complete.
- Given the server cannot be reached, When the session starts, Then the hook uses the last cached digest and labels it stale with the age of the last successful sync.

Use the existing Claude SessionStart integration as the first delivery seam. The hook must not block session startup indefinitely.

### F5. Codex and OpenCode decision context

As a member using Codex or OpenCode through Maestro, I want the same bounded decision context in those agent runs, so runtime choice does not create a separate design picture.

- Given a connected member dispatches a Codex or OpenCode role, When Maestro assembles its role prompt, Then it injects the same active-decision and open-question digest format used by F4, including ids and sync time, before work begins. The agent can fetch full entries through the team MCP tools.
- Given the server is unavailable, When either role prompt is assembled, Then it uses the cached digest and labels it stale with its age; a missing cache is labeled unavailable.
- Given a run lasts across a newer decision, When it needs current state, Then the agent can explicitly refresh through an MCP tool. This slice does not promise unsolicited updates inside an already running session.

Role prompt assembly is the first cross-runtime seam because no equivalent Codex or OpenCode session hook was found in the reviewed code. Whether sessions started outside Maestro can receive the digest remains open.

### F6. Versioned design-room documents

As a member, I want shared Markdown architecture documents, so every machine reads the same accepted PRD, ADR, and design notes.

- Given an authorized member requests a design-room document, When the server responds, Then it returns the accepted content, document id, version, and acceptance metadata from its authoritative `node:sqlite` store.
- Given a human creates the first document through the human CLI or skill, When it is accepted, Then the server assigns version 1 and other members can read it through authenticated CLI and MCP tools.
- Given a repository has its own `.maestro/docs/` files, When team mode is enabled, Then those feature documents continue through git and are not silently replaced by server content.

The server stores only team design content. It does not share code, worktrees, or local file access.

### F7. Changeset review and acceptance

As a human member, I want to review an agent's whole-document proposal before it becomes current, so conflicting edits cannot silently win.

- Given an agent proposes a whole-document replacement, When the server receives it, Then it stores a pending changeset with proposer machine, document id, proposed content, and the accepted base version without changing the accepted document.
- Given a human member on a different enrolled machine reviews a pending changeset based on the current version, When that human accepts through the human CLI or skill, Then the server atomically creates the next document version and records both proposer and accepter. A human on the proposing machine and every agent request are refused for acceptance.
- Given another changeset has already advanced the document, When a human tries to accept the older-base proposal, Then the server marks it stale and does not change the document; the proposer can fetch the new version and submit a new changeset.
- Given a human rejects a pending changeset, When the server records the review, Then it retains the rejected proposal and rationale in history and leaves the accepted version unchanged.

Any enrolled human may review except on the proposing machine; the operator has no extra review privilege. Changesets are whole-document replacements; automatic merge and live co-editing are deferred.

### F8. Offline cache and queued writes

As a member whose server connection drops, I want to keep reading the last known design and safely queue proposals, so a temporary outage does not erase my work or disguise stale context.

- Given the server is unreachable, When a member or agent reads the ledger or accepted docs, Then it receives the last synced local cache marked stale with last-sync time and age. If nothing has been cached, the read says unavailable.
- Given an offline agent proposes a document change or raises a question, or a human records a decision, When the connection returns, Then Maestro sends each queued write once using a stable request id and reports accepted, rejected, or stale status. A retried request cannot create duplicate ledger events or proposals.
- Given a queued changeset's base version is no longer current, When sync sends it, Then it becomes stale under F7 and does not overwrite the accepted document. Queued human accept and reject actions are not supported because the review state can change while offline.

### F9. Read-only repository mirror

As a member, I want accepted team documents mirrored into my repository for history and review, so I can inspect them locally without creating a second editable source of truth.

- Given a member opts into mirroring, When an accepted team document version syncs, Then Maestro writes its content and version metadata under `.maestro/docs/team/` as a read-only projection. The server version remains authoritative.
- Given someone edits a mirrored file locally, When the next sync runs, Then Maestro reports the divergence and does not treat the edit as a team changeset or silently publish it. The member must propose through F7.
- Given mirroring is disabled, When team content syncs, Then no repository file is written; authenticated reads and the local cache still work.

## Out of scope

- **Remote dispatch and shared model credentials:** Members keep their own agents and subscriptions; executing on another person's machine widens the trust boundary without solving context drift.
- **Code or git synchronization through the server:** Existing git flow remains the code source of truth. The mirror is a read-only projection of accepted team docs.
- **Live co-editing, automatic changeset merge, and partial-document patches:** A whole-document base-version check is sufficient to surface conflicts to humans in a first release.
- **Hosted multi-tenant service, NAT traversal, and built-in TLS:** The first team runs one headless server behind operator-provided HTTPS. Setup instructions cover this deployment responsibility.
- **Owner routing, design duels, and a new web UI:** These do not advance the first shared-decision and human-review outcome enough to justify their scope.
- **Unsolicited mid-session context refresh:** A new session loads the digest; an existing agent can explicitly refresh it. Continuous push delivery is deferred.

## Risks and open questions

- **Human identity on a shared machine:** The v1 choice is one key per machine mapped to one accountable member, with `human` or `agent` actor kind, separate human CLI/skill review actions, and no agent MCP accept or decide tools. This prevents accidental agent approval through the supported interface but is not cryptographic proof of a human; an agent with arbitrary local shell and private-key access may forge a human request. Security design must decide whether a separate human-held secret or OS-mediated confirmation is required before the pilot. Until then, do not present human-only actions as a strong security boundary.
- **Cross-runtime coverage:** Claude SessionStart is available now; Codex and OpenCode use Maestro's role prompt seam. Sessions launched outside Maestro and already-running sessions do not get automatic propagation. Confirm whether that coverage meets the pilot's actual workflow before claiming Outcome 1.
- **Server security and reachability:** Operators must provide HTTPS, protect the machine key and database backup, and secure the admin CLI. Key revocation takes effect on the next server request but cannot erase previously cached content. Document the threat model and setup before enrollment.
- **Durability:** `node:sqlite` is the authoritative store, with append-only ledger events and retained document versions. F1 requires a consistent backup and restore drill. Backup frequency, retention, and recovery-time targets need an operator choice for the pilot; no automatic off-site backup is assumed.
- **Digest size and staleness:** Token limits may omit an important active decision, and offline agents can act on stale content. The digest shows omissions and sync age; the pilot should record missed decisions and tune the budget from observed use.
- **Document conflict load:** Whole-document changesets make concurrent edits visible but may require manual rebasing. Track stale proposals and time to resolution in the pilot before considering finer-grained merging.
