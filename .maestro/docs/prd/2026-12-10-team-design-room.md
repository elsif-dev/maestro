# Team design room
**Status:** Approved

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
3. In the pilot, at least 80% of decisions used in subsequent design-room changeset review rationales and new decision rationales are cited by ledger id or linked full entry, and every recorded decision has an actor, rationale, and time. Manually audit the first 20 eligible rationales or all eligible rationales if fewer than 20. No sub-feature automates this pilot metric; it measures shared understanding rather than the number of tools installed.
4. After a server restart and restore of a documented backup, accepted document versions and ledger entries remain readable in order. Verify with a restore drill before the pilot.

These targets are pilot acceptance criteria, not claims about current behavior. Capture a baseline of manual relays and context mismatches in the same pilot before judging reduction. The server coordinates only; it never starts models or dispatches work to member machines.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Team server and machine access | Connection | Operator; human members | — | #446 |
| F2 | Member connection and identity | Connection | Human members; agents | F1 | #447 |
| F3 | Shared decision ledger | Decisions | Human members; agents | F2 | #448 |
| F4 | Claude decision context | Decisions | Agents; human members | F3 | #449 |
| F5 | Codex and OpenCode decision context | Decisions | Agents; human members | F3 | #451 |
| F6 | Versioned design-room documents | Design room | Human members; agents | F2 | #452 |
| F7 | Changeset review and acceptance | Design room | Human members; agents | F6 | #453 |
| F8 | Offline read cache | Resilience | Human members; agents | F3, F6 | #454 |
| F9 | Queued offline writes | Resilience | Human members; agents | F3, F7, F8 | #455 |
| F10 | Read-only repository mirror | Resilience | Human members | F6, F7 | #456 |

### F1. Team server and machine access

As an operator, I want a headless, self-hosted server and an explicit machine allowlist, so only enrolled machines can reach team content and I can revoke access.

- Given an operator runs the foreground `maestro team serve` command with valid configuration and a writable database, When it binds its configured address, Then it serves plain HTTP for deployment behind operator-provided HTTPS (for example a reverse proxy or Tailscale), stays in the foreground for operator-provided process supervision such as systemd, and does not perform NAT traversal or start a model. The deployment guide documents supervision.
- Given server configuration is invalid or its database cannot be written, When the operator starts `maestro team serve`, Then it exits nonzero with a clear diagnostic instead of serving partial state.
- Given a member has generated an Ed25519 keypair, When the operator adds its public key with an admin CLI, Then requests signed by that key are authorized as one named member and requests from unknown keys are rejected. Each signature covers the HTTP method, path, body hash, timestamp, and a unique nonce. The server rejects timestamps outside a ±5-minute window and nonces already seen while their signed timestamp remains within that window; it evicts nonce records only after that timestamp can no longer pass validation, so replay storage stays bounded without reopening the replay window.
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
- Given a cached digest exists, When a Claude session starts, Then the hook serves it immediately while it refreshes when possible; if it waits for a fetch, the fetch has a timeout of at most two seconds. The hook never blocks session start for more than two seconds. If the server cannot be reached, it labels the cached digest stale with the age of the last successful sync; without a cache it says unavailable.
- Given the Claude hook successfully fetches a digest, When it records the result, Then it stores only the last fetched digest and sync metadata in one row of a local `node:sqlite` cache table in the member checkout's `.maestro/maestro.db`, created through an append-only migration, so the next session can reuse it without F8.

Use the existing Claude SessionStart integration as the first delivery seam. F4 and F5 share one digest-format routine and one digest-cache schema; whichever slice lands first adds the append-only migration. Neither runtime owns a separate definition of active decisions, omission markers, or sync age.

### F5. Codex and OpenCode decision context

As a member using Codex or OpenCode through Maestro, I want the same bounded decision context in those agent runs, so runtime choice does not create a separate design picture.

- Given a connected member dispatches a Codex or OpenCode role, When Maestro assembles its role prompt, Then it injects the same active-decision and open-question digest format used by F4, including ids and sync time, before work begins. The agent can fetch full entries through the team MCP tools.
- Given the server is unavailable, When either role prompt is assembled, Then it uses the cached digest and labels it stale with its age; a missing cache is labeled unavailable.
- Given a role prompt fetches a digest successfully, When Maestro records the result, Then it stores only the last fetched digest and sync metadata in the same one-row local `node:sqlite` cache table specified by F4, created through an append-only migration even if F5 ships first. F5 does not require F8's wider read cache.
- Given a run lasts across a newer decision, When it needs current state, Then the agent can explicitly refresh through an MCP tool. This slice does not promise unsolicited updates inside an already running session.

Role prompt assembly is the first cross-runtime seam because no equivalent Codex or OpenCode session hook was found in the reviewed code. F4 and F5 share one digest-format routine, and F5 depends directly on F3. Whether sessions started outside Maestro can receive the digest remains open.

### F6. Versioned design-room documents

As a member, I want shared Markdown architecture documents, so every machine reads the same accepted PRD, ADR, and design notes.

- Given an authorized member requests a design-room document, When the server responds, Then it returns the accepted content, document id, version, and acceptance metadata from its authoritative `node:sqlite` store.
- Given a human creates the first document through the human CLI or skill, When it is accepted, Then the server assigns version 1 and other members can read it through authenticated CLI and MCP tools.
- Given a repository with existing `.maestro/docs/` files and a clean git status, When team mode is enabled without opting into the F10 mirror, Then those files remain byte-identical and git status remains clean.

The server stores only team design content. It does not share code, worktrees, or local file access.

### F7. Changeset review and acceptance

As a human member, I want to review an agent's whole-document proposal before it becomes current, so conflicting edits cannot silently win.

- Given an agent proposes a whole-document replacement, When the server receives it, Then it stores a pending changeset with proposer machine, document id, proposed content, and the accepted base version without changing the accepted document.
- Given a human member on a different enrolled machine reviews a pending changeset based on the current version, When that human accepts through the human CLI or skill, Then the server atomically creates the next document version and records both proposer and accepter. A human on the proposing machine and every agent request are refused for acceptance.
- Given another changeset has already advanced the document, When a human tries to accept the older-base proposal, Then the server marks it stale and does not change the document; the proposer can fetch the new version and submit a new changeset.
- Given a human rejects a pending changeset, When the server records the review, Then it retains the rejected proposal and rationale in history and leaves the accepted version unchanged.

Any enrolled human may review except on the proposing machine; the operator has no extra review privilege. Changesets are whole-document replacements; automatic merge and live co-editing are deferred.

### F8. Offline read cache

As a member whose server connection drops, I want to read the last known decisions and design documents, so an outage does not disguise stale context.

- Given the server is unreachable, When a member or agent reads the ledger or accepted docs, Then it receives the last synced local content marked stale with last-sync time and age. If nothing has been cached, the read says unavailable.
- Given a successful sync, When Maestro stores ledger entries and accepted docs, Then it extends the one-row digest cache specified by F4 and F5 with those records in the member checkout's `.maestro/maestro.db` through append-only migrations. If neither context slice has shipped, F8 creates the same compatible digest-cache table before extending the store. A second process in the same checkout can read the cache after the first exits.
- Given F4 or F5 is present, When its context loader uses the shared digest cache after F8 is installed, Then it still reads the same last fetched digest and sync metadata; F8 does not require either runtime slice to ship.

### F9. Queued offline writes

As a member working through a connection loss, I want my permitted writes queued locally, so I can send them once the server returns without duplicating or overwriting newer work.

- Given an offline agent proposes a document change or raises a question, or a human records a decision, When the connection returns, Then Maestro sends each queued write using a stable request id and reports accepted, rejected, or stale status. A retried request cannot create duplicate ledger events or proposals.
- Given a queued changeset's base version is no longer current, When sync sends it, Then it becomes stale under F7 and does not overwrite the accepted document. Queued human accept and reject actions are not supported because the review state can change while offline.
- Given the process exits after queueing a permitted write, When it restarts before reconnecting, Then the write remains in the local `node:sqlite` store and can be sent after reconnect.

### F10. Read-only repository mirror

As a member, I want accepted team documents mirrored into my repository for history and review, so I can inspect them locally without creating a second editable source of truth.

- Given a member opts into mirroring, When an accepted team document version syncs, Then Maestro writes its content and version metadata under `.maestro/docs/team/` as a read-only projection. The server version remains authoritative.
- Given someone edits a mirrored file locally, When the next sync runs, Then Maestro reports the divergence and does not treat the edit as a team changeset or silently publish it. The member must propose through F7.
- Given mirroring is disabled, When team content syncs, Then no repository file is written; authenticated reads and the local cache still work.

## Supporting tasks

- **Team-mode skill and human CLI surface (dev-owned)** (#457): Provide `key`, `connect`, `decide`, `accept`, and `reject` actions, with the human confirmation and actor-kind behavior described in F2. This work unblocks F2, F3, and F7; agent MCP tools retain their narrower permissions.
- **Deployment guide (before pilot)** (#458): Extend `docs/setup.md` with team-server setup behind operator-provided HTTPS via reverse proxy or Tailscale, public-key enrollment and revocation, foreground-command supervision, and backup and restore instructions.
- **Human-identity threat-model decision (with F2; decision before pilot)** (#459): Record whether a separate human-held secret or OS-mediated confirmation is required for `human` actor kind. F2 may ship with its documented limitation before that decision; the pilot may not rely on human-only acceptance until the decision is recorded.
- **Fake in-memory team-server test harness (before F1 implementation)** (#460): Provide injectable transport and clock behavior so server and client tests exercise signatures, replay rejection, failures, and sync without starting a real network server, model CLI, or cmux session.
- **Backup and restore drill runbook and rehearsal (part of F1 acceptance)** (#461): Document the consistent `node:sqlite` backup and restore procedure, then rehearse it and verify restored event and document-version ids before the pilot.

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
- **MCP client placement:** HLD must choose whether team MCP tools live inside the existing loopback daemon and make outbound signed calls, or use a separate client module. Either placement must preserve the existing local daemon authorization boundary and the signed server-request contract.
- **Server security and reachability:** Operators must provide HTTPS, protect the machine key and database backup, and secure the admin CLI. Key revocation takes effect on the next server request but cannot erase previously cached content. Document the threat model and setup before enrollment.
- **Durability:** `node:sqlite` is the authoritative store, with append-only ledger events and retained document versions. F1 requires a consistent backup and restore drill. Backup frequency, retention, and recovery-time targets need an operator choice for the pilot; no automatic off-site backup is assumed.
- **Digest size and staleness:** Token limits may omit an important active decision, and offline agents can act on stale content. The digest shows omissions and sync age; the pilot should record missed decisions and tune the budget from observed use.
- **Document conflict load:** Whole-document changesets make concurrent edits visible but may require manual rebasing. Track stale proposals and time to resolution in the pilot before considering finer-grained merging.
