# Team design room
**Status:** Draft

## Problem

Small teams designing one product with agents currently keep separate local pictures of the architecture. Decisions and questions travel through people copying text between sessions. An agent may proceed from an old or half-agreed choice, and competing document edits can diverge without a shared acceptance point. The approved concept, the 2026-12-10 interview notes, and the 2026-12-16 Slack pivot notes identify these pains. They do not establish a measured baseline for propagation time or drift frequency.

**Amended (2026-12-16):** The smallest useful outcome is unchanged in kind. A decision one member records in the project's maestro Slack channel appears, with its Slack source, in another member's next agent session, and a shared architecture document can be proposed by an agent and accepted by a different human. The accepted document lands in git only when its base blob is still current, so a concurrent edit is not overwritten quietly. A ledger alone would leave design documents fragmented. Propagation depends on an agent syncing the channel into the local cache; the session hook reads that cache and does not call Slack itself.

## Who it serves

- **Human architects and product teammates in groups of 3–6:** agree on decisions, answer open questions, and accept proposed PRD, ADR, and design document revisions in Slack, without relaying them by hand.
- **Their local coding agents:** read the current shared decisions and the git design documents, raise questions, and propose document changes while each member keeps their own runtime and subscription.
- **The member who configures the project's team block and Slack channel:** commit the shared `team:` block and point it at one maestro channel. **Amended (2026-12-16):** Configuring the block grants no special approval power. This member records decisions and accepts proposals under the same rules as every other human Slack user.

Each member trusts teammates with design content, and does not grant them command execution on their machine. Code stays in git. Accepted design documents live in git under `.maestro/docs/team/`. The decision ledger lives in the shared Slack channel. Maestro holds no Slack credentials.

## Outcomes

1. **Amended (2026-12-16):** In a 3–6 member pilot, at least 90% of decisions posted to the channel appear, with ledger id and sync age, in another member's next newly started agent session within five minutes of the Slack post, without manual copying. Measure from the Slack message time to the first context load that contains that decision in the other member's new session. The hook reads only the local cache, so the result depends on an agent-driven sync into that checkout. Report sessions that never synced, and checkouts with team mode disabled, separately.
2. **Amended (2026-12-16):** In the pilot, every design-room document version that lands on the default branch is attributable to one proposing Slack user or agent-marked post and a different accepting Slack human. A proposal whose base blob is no longer the default-branch blob never lands. Verify by auditing the Slack channel and git history, and by a two-proposer collision: accept two proposals from the same base, land one, and confirm the other is marked stale in its thread and does not land.
3. **Amended (2026-12-16):** In the pilot, at least 80% of decisions used in later design-room review rationales and new decision rationales cite a ledger id or link the Slack message, and every recorded decision has a Slack user, a rationale, and a time. Manually audit the first 20 eligible rationales, or all of them when fewer than 20 exist. No sub-feature automates this pilot metric. It measures shared understanding.
4. **Amended (2026-12-16):** With team mode disabled, Maestro makes no Slack calls and activates no team hooks, digest injection, or team tools, and the repository is unchanged. With Slack unavailable, Slack-backed reads are labeled stale with age, or unavailable when no cache exists, and writes fail with a clear error and are not queued. Verify with a disabled `team` block and with the fake Slack fixture returning failure.

These targets are pilot acceptance criteria, except outcome 4, which is a release check. They are not claims about current behavior. Capture a baseline of manual relays and context mismatches in the same pilot before judging reduction. Team mode shares design context only. It never starts models or dispatches work to member machines.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Team config and enablement | Connection | Configuring member; human members | — | |
| F2 | Slack connection and identity | Connection | Human members; agents | F1 | #447 |
| F3 | Shared decision ledger in Slack | Decisions | Human members; agents | F2 | #448 |
| F4 | Claude decision context | Decisions | Agents; human members | F3, F8 | #449 |
| F5 | Codex and OpenCode decision context | Decisions | Agents; human members | F3, F8 | #451 |
| F6 | Design-room documents in git | Design room | Human members; agents | F1 | #452 |
| F7 | Changeset review and acceptance | Design room | Human members; agents | F3, F6 | #453 |
| F8 | Throttled sync and stale read cache | Resilience | Human members; agents | F3 | #454 |

### F1. Team config and enablement

**Amended (2026-12-16):** As a member who configures the project, I want a committed team block that stays off until the team enables it, so a checkout gains Slack behavior only when this repository has opted in.

The block lives in the committed `.maestro/config.yml` and is validated by `ConfigSchema`. A missing `team` key means team mode is off. `enabled` defaults to false. When `enabled` is true, `slack.channel.id` and `slack.channel.name` are required. When the channel object is present while disabled, both fields are still non-empty strings, so a typo is caught before enablement. Unknown keys fail validation. The same committed channel is the team's one maestro channel.

```yaml
team:
  enabled: false
  slack:
    channel:
      id: C0123CHANNEL
      name: maestro
```

Team modules receive the parsed config. They do not read `process.env`. The repository rule still holds: only `src/config/` and `src/runner/` read `process.env`. This work adds no runtime dependency, no native module, and no non-erasable TypeScript.

- Given a committed config with no `team` block, or with `team.enabled` false, When Maestro loads that config and a session starts, Then Maestro registers no team tools, injects no decision digest, activates no team hook behavior, makes no Slack call, and leaves the repository files unchanged.
- Given `team.enabled` is true and `slack.channel` has a non-empty id and name, When `ConfigSchema` validates the committed file, Then every member checkout of that revision uses that channel for team mode.
- Given `enabled` is true and the channel id or name is missing, or the `team` block contains an unknown field, When config loads, Then validation fails with a field-specific error and team mode does not start from a partial block.

### F2. Slack connection and identity

**Amended (2026-12-16):** As a member, I want a connection check against our maestro channel and a clear Slack identity, so I can join the team without giving Maestro a Slack token or mistaking an agent post for a human decision.

The team skill checks that this agent's Slack MCP is present and can read and post in the configured channel. Maestro does not embed an MCP client and does not store a Slack credential. The check reports the Slack user, the channel id and name, and the last successful sync time.

**Assumption (accepted, 2026-12-16):** Members are Slack users. The Slack MCP acts as the signed-in Slack user, so an agent that can call Slack write tools could forge a human-looking post. Maestro's team tools never expose decide, accept, or reject, and the skill does not instruct an agent to perform those actions. That limit is not a cryptographic boundary. #459 is settled on this risk.

- Given team mode is enabled and the Slack MCP can read and post in the configured channel, When the member runs the team connection check, Then Maestro reports success with the Slack user, the channel id and name, and the last successful sync time.
- Given the Slack MCP is missing, Slack auth is expired, the channel id is not found, or the signed-in user is not a member of the channel, When the connection check runs, Then Maestro reports that case on its own and does not report success. A transport failure is reported separately from those four cases.
- Given an agent posts through a Maestro team tool, When the message appears in the channel, Then the message shows a visible agent marker and the Slack user the MCP is acting as.
- Given a ledger decision or a changeset acceptance is evaluated, When Maestro decides whether it counts, Then it counts only a human action in the Slack client, by reaction or thread reply, from a Slack user, and agent-marked actions do not count. The Maestro team tools are read, propose, raise-question, and sync only.

### F3. Shared decision ledger in Slack

**Amended (2026-12-16):** As a human member, I want one Slack channel to hold our decisions and open questions, so the team can see what is settled, why, and what still needs an answer.

Each ledger event is one Slack message: a decision, an open question, an answer, or a supersede. Maestro tools format the messages agents are allowed to post, and they parse channel history into active decisions, open questions, and history. Agents may post open questions only. A decision, answer, or supersede counts only when a Slack user posts it from the Slack client without the agent marker. History is derived by reading messages. Maestro does not rewrite a Slack message to edit the past.

**Assumption (draft, 2026-12-16):** A ledger message starts with the visible line `maestro-team <kind>` or `maestro-team agent <kind>`. Kind is `decision`, `question`, `answer`, or `supersede`. The event id is the Slack message timestamp. A decision or supersede includes the text and a rationale. A decision may name ids it retires. An answer names the question id and the answer text. A question includes the question text. A message that misses its required fields is reported as invalid and does not enter the active set. The setup guide records the grammar. The tokens are a draft until implementation locks them.

**Assumption (draft, 2026-12-16):** The parser reports edits and deletions and never hides them. An edited message stays the same event id, uses the edited body, and is listed as edited. A message Slack marks deleted, or a timestamp that was inside a previously fetched range and is absent when that same range is read again, is withdrawn: it leaves the active set and remains listed under withdrawn. Messages older than the history window Slack returns are not treated as withdrawn. The sync reports that older history is unavailable. The digest includes a count of edits and withdrawals observed on the latest sync.

- Given a Slack user posts a valid decision, answer, or supersede from the Slack client without the agent marker, When a sync parses the channel, Then the event is stored under its Slack timestamp with that Slack user, the message time, and its text, and earlier events remain in history.
- Given an agent calls raise-question, When Maestro posts, Then the channel gains one agent-marked question message.
- Given an agent-marked message uses kind decision, answer, or supersede, When the parser runs, Then that message does not settle or retire a decision.
- Given the channel has ledger messages, When a member or agent uses the team read tool, Then the tool returns the derived active decisions, open questions, and history, including invalid, edited, and withdrawn entries in the report.
- Given a ledger message is edited or deleted inside a range the checkout has already fetched, When the next sync parses that range, Then the report includes the edit or the withdrawal, a deleted event leaves the active set, and the parser does not drop the change without a report.

### F4. Claude decision context

**Amended (2026-12-16):** As a member using Claude Code, I want a new session to receive the cached decision digest immediately, so I can work from the team's shared design without pasting it, and without the hook calling Slack.

The SessionStart hook reads the shared cache from F8. It serves active decisions and open questions, with ledger ids and sync age. Superseded and withdrawn decisions are omitted from the active digest. Full entries remain available through the team read tool. The team skill tells the agent to sync at session start. A sync after the hook updates the cache for a later refresh and for the next session. F4 and F5 share one digest routine over the F8 cache. Either runtime slice may ship first and include that routine. The routine's numeric budget is one shared constant documented in the setup guide.

**Assumption (open):** This PRD does not fix the budget number. The pilot may change the constant. Truncation behavior below is required at whatever budget is set.

- Given team mode is enabled and a cached digest exists, When a Claude session starts, Then the SessionStart hook injects the active-decision and open-question digest with ledger ids and sync age, returns within two seconds, and makes no Slack call.
- Given no cached digest exists, When a Claude session starts, Then the hook injects an unavailable label and returns within two seconds without blocking session start.
- Given the last successful sync is older than one minute or the latest sync attempt failed, When a Claude session starts, Then the hook labels the cached digest stale and includes the age of the last successful sync.
- Given the active set does not fit the shared digest budget, When the digest is built, Then items are kept in Slack-timestamp order, decisions before open questions, the remainder is dropped from the end, and the digest includes an omitted-count marker. The digest does not describe a truncated list as complete.
- Given the team skill is active, When a Claude session starts, Then the skill instructs the agent to sync and to refresh the digest when that sync returns a newer cache.

### F5. Codex and OpenCode decision context

**Amended (2026-12-16):** As a member using Codex or OpenCode through Maestro, I want the same cached decision digest in those role prompts, so the runtime does not create a second design picture.

Role prompt assembly is the seam. This slice does not add a Codex or OpenCode session hook. The prompt uses the F4 digest routine and the F8 cache. The agent can refresh explicitly through the team tool. Whether a Codex or OpenCode session on the member's machine has a Slack MCP is open. If it does not, the role still reads the shared cache, and a sync has to come from another session in that checkout that can call Slack.

- Given team mode is enabled and Maestro assembles a Codex or OpenCode role prompt, When the prompt is built, Then it includes the same active-decision and open-question digest as F4, with ledger ids, the omitted-count marker when truncation applies, and the same fresh, stale, or unavailable label from the shared cache.
- Given the shared cache is missing or the last successful sync is older than one minute, When the role prompt is assembled, Then a missing cache is labeled unavailable and an older cache is labeled stale with its age.
- Given a run needs a newer digest, When the agent calls the team refresh tool, Then Maestro rebuilds the digest from the shared cache. A running session receives no unsolicited refresh.
- Given the Codex or OpenCode runtime has no Slack MCP, When the role prompt is assembled, Then Maestro still injects the shared cache and does not require that runtime to call Slack.

### F6. Design-room documents in git

**Amended (2026-12-16):** As a member, I want our architecture documents in the repository, so every checkout reads the same accepted PRD, ADR, and design notes from git.

Documents live under `.maestro/docs/team/` as Markdown. Git is authoritative. The version of a file is its git blob sha. Agents read the file in the checkout or call the team read tool, which returns the content and the blob sha and does not call Slack. Files that already exist under `.maestro/docs/` outside `.maestro/docs/team/` stay byte-identical when team mode runs.

- Given a design-room document is committed under `.maestro/docs/team/`, When a member or agent reads it from the checkout or from the team read tool, Then the content matches that file and the reported version is its git blob sha.
- Given team mode is enabled, When an agent reads a design-room document, Then the read uses the git file or the team read tool and makes no Slack call.
- Given a repository already has files under `.maestro/docs/` outside `.maestro/docs/team/`, When team mode is enabled and a team document is added under `.maestro/docs/team/`, Then those existing files remain byte-identical.

### F7. Changeset review and acceptance

**Amended (2026-12-16):** As a human member, I want to accept or reject an agent's whole-document proposal in Slack before it can land, so conflicting edits cannot slip onto the default branch.

A proposal is one Slack thread. The message includes the path under `.maestro/docs/team/`, the full proposed document, the base blob sha, and a visible agent marker when an agent proposed it. A new file uses base `none`. The accepted git file is unchanged when the proposal is posted. Acceptance and rejection are human actions in the Slack client, from a Slack user other than the proposer. Agent-marked actions do not count. The configuring member has no extra review power.

On the accepter's later sync, that member's Maestro checks the default branch. When the path's blob sha still equals the proposal base (`none` means the path is absent), Maestro opens one small docs pull request through the existing pull-request flow. The pull request changes only that document, and its body cites the proposal timestamp, the proposing Slack user, the accepting Slack user, and the base sha. Maestro does not merge the pull request and does not bypass branch protection. A later sync for the same proposal reuses that pull request. When the default branch no longer has the base blob, Maestro opens no pull request and posts a stale notice in the thread, including the blob sha now on the default branch. The stale notice carries the agent marker and does not count as a decision.

**Assumption (draft, 2026-12-16):** Accept is a `white_check_mark` reaction on the proposal, or a thread reply whose first line is `maestro-team accept`. Reject is a thread reply whose first line is `maestro-team reject` and whose following lines are the rationale. Other reactions do not count. A rejection is kept in the thread. The setup guide records these tokens with the ledger grammar.

- Given an agent calls propose with a path and a full document, When Maestro posts, Then the channel has a proposal thread containing that document, the `.maestro/docs/team/` path, the base blob sha or `none`, and a visible agent marker, and the git file is unchanged.
- Given a Slack user other than the proposer accepts by the draft accept action, and the action has no agent marker, When the accepter's Maestro next syncs and the default branch still has that base blob, Then Maestro opens or reuses one docs pull request through the existing pull-request flow and does not merge it.
- Given the default branch blob for that path differs from the proposal base, When the accepter's Maestro syncs, Then Maestro opens no pull request and posts a stale notice in the proposal thread.
- Given a different Slack user posts the draft reject reply with a rationale, and the reply has no agent marker, When the thread is parsed, Then the rejection and rationale remain in the thread and Maestro opens no pull request.
- Given the proposer Slack user, or any agent-marked reaction or reply, attempts to accept or reject, When the parser evaluates the action, Then the action does not count as acceptance or rejection.

### F8. Throttled sync and stale read cache

**Amended (2026-12-16):** As a member, I want Slack reads throttled and cached in the checkout, so a channel outage is visible as stale context and a failed write is not stored for later.

Sync reads Slack messages newer than the checkout's last synced Slack timestamp. All sessions in that checkout share one Slack read per minute, recorded in the checkout database, so a fresher cache skips the call and two sessions cannot both start a read in the same minute. The clock is injectable. On a rate-limit error, the next read waits at least the `Retry-After` interval when Slack sends one, and otherwise keeps the one-minute ceiling. While the refresh is waiting or has failed, readers get the cache labeled stale with its age.

The cache is the checkout's `.maestro/maestro.db`, added by one append-only migration. It holds the sync cursor, the last successful sync time, the parsed ledger state needed to notice edits and deletions, and the shared digest fields F4 and F5 read. F4 and F5 do not add a second cache schema. Design documents are not copied into this cache. They are read from git.

When Slack is unavailable, auth has expired, or the Slack MCP is missing, ledger and digest reads return the cached content labeled stale with age, or unavailable when no successful cache exists. Team writes, including propose and raise-question, fail with a clear error. Maestro does not queue them. A rate-limited write fails the same way and includes the wait time when Slack provided one.

- Given the checkout has a stored Slack timestamp, When a session syncs, Then Maestro requests only messages newer than that timestamp and updates the cursor after a successful parse.
- Given any session in the checkout completed a successful sync less than one minute ago, When another session syncs, Then Maestro makes no Slack call and serves that fresher cache without a stale label.
- Given Slack returns a rate-limit error, When sync handles it, Then the next Slack read waits at least the `Retry-After` interval when one is present, otherwise at least one minute, and readers receive the cached digest labeled stale with its age.
- Given a successful sync, When Maestro stores the result, Then it writes the shared digest and ledger cache through one append-only migration in the checkout's `.maestro/maestro.db`, and the F4 hook and the F5 prompt read that same schema.
- Given Slack cannot be reached, auth is expired, or the Slack MCP is missing, When a member or agent reads the ledger or digest, Then the read returns the cached content labeled stale with its age, or unavailable when the checkout has no successful cache.
- Given Slack is unavailable or rate-limits a post, When a member or agent attempts a team write, Then the write fails with a clear error and Maestro does not queue it for a later sync.

## Supporting tasks

- **Team skill and Maestro team MCP tools** (#457): Skill instructions for calling the agent's Slack MCP tools: read channel history since a Slack timestamp, post a message, and read thread replies and reactions. Maestro tools format and parse ledger and proposal posts, sync them into the F8 cache, and report connection status. The tools are read, propose, raise-question, and sync. There is no decide, accept, or reject tool for agents. This work unblocks F2, F3, and F7.
- **Slack setup guide** (#458): Extend `docs/setup.md` with how to install and authorize the Slack MCP for each runtime, how to create the maestro channel, how to commit the `team:` block, and notes on Slack rate limits, message length, and workspace retention.
- **Fake Slack MCP fixture harness** (#460): Recorded or fake channel history, reactions, threads, rate-limit errors, and auth errors, plus an injectable clock. Tests exercise sync, parse, and failure paths without calling real Slack, a model CLI, or cmux or herdr. Land this before implementation tests for F2, F3, and F8.

## Out of scope

**Amended (2026-12-16):** The Slack pivot keeps the original product limits that still apply, and adds the Slack-specific limits below.

- **Remote dispatch and shared model credentials:** Members keep their own agents and subscriptions. Running work on another person's machine widens the trust boundary and does not fix context drift.
- **Code or git synchronization through Slack:** Git remains the source of truth for code and for `.maestro/docs/team/`. Slack carries ledger messages and proposal threads.
- **Live co-editing, automatic merge, and partial-document patches:** A whole-document base-blob check is enough to surface conflicts to humans in this release. Maestro opens a docs pull request and does not merge it.
- **Owner routing, design duels, and a new web UI:** These do not advance the first shared-decision and human-review outcome enough to justify their scope.
- **Unsolicited mid-session context refresh:** A new session loads the cached digest. A running agent can refresh it through the team tool.
- **Slack bot tokens, app tokens, or Maestro holding Slack credentials:** The member's Slack MCP is the only Slack access. Maestro stores no Slack secret.
- **An MCP client inside Maestro:** Agents call the Slack MCP already configured for their runtime. Maestro adds no MCP client and no new dependency for this.
- **Queued offline writes:** A failed propose, question, decision post, or review post stops with a clear error. Slack provides no request id that would make a hidden retry safe.
- **Slack canvases as the design documents:** Accepted documents live in git under `.maestro/docs/team/`.
- **A self-hosted team server:** The maestro channel and git replace it.

## Risks and open questions

- **Forgeable human actions (accepted, #459 settled):** The Slack MCP is user-scoped and posts as the signed-in Slack user. An agent with Slack write tools could post a decision or an accept that the parser treats as human. Maestro's skill and team tools do not instruct or expose decide or accept. This is a documented, accepted limit, not a cryptographic proof of a human. Do not describe human-only actions as a strong security boundary.
- **Edits, deletes, and workspace retention:** The ledger is Slack history. It is not an append-only log enforced by a server. Message edits, deletes, and the workspace retention policy can change what a later sync sees. The draft parser reports edits, treats in-range deletions as withdrawals, and reports a gap when older history is outside the returned window. Free-plan history limits make that gap likely. Confirm the draft rule before implementation locks it.
- **Rate limits and plan tiers:** Throttling and `Retry-After` backoff bound reads. A workspace plan that hides or delays history can still leave a checkout stale past the five-minute outcome. The pilot should record rate-limit hits and history gaps.
- **Propagation depends on agent sync:** The session hook and the role prompt read the local cache. A decision reaches another member only after some agent in that checkout syncs. Sessions that never sync are outside outcome 1's success count and must be reported separately. Confirm that the pilot's real workflow starts sessions often enough to meet the five-minute target.
- **Codex and OpenCode Slack MCP availability (open):** F5 injects the shared cache either way. If those runtimes cannot call the Slack MCP, only another session in the same checkout can refresh it. Confirm each pilot member's runtime setup before counting those sessions toward outcome 1.
- **Message format stability (open):** The `maestro-team` lines, the accept reaction, and the reject reply are a draft grammar. Lock them in the setup guide before implementation. A later change needs a parser that still reads messages already in the channel, or a one-time channel convention.
- **Third-party workspace:** Decision text and full proposal documents sit in a Slack workspace the team does not host. Retention, export, admin access, residency, and confidentiality follow that workspace. Accepted documents also land in git. The team chooses the workspace with that exposure in mind.
- **Digest size:** The shared budget can omit an active decision. The omitted-count marker makes the omission visible, and the read tool returns the full active set. The pilot should record omitted decisions and adjust the constant from observed use.
- **Document conflict load:** Whole-document proposals make concurrent edits visible and can require a human to propose again after a stale base. Track stale proposals and time to a landed pull request in the pilot before considering smaller patches.

## Revision history

Append later revisions below this list. Do not rewrite these entries.

- 2026-12-10: Approved original (self-hosted team server, per-machine Ed25519 keypairs); merged in PR #462 at 2107f51.
- 2026-12-16: Slack pivot. Replaced the team server and keypair auth with the Slack MCP and a per-project maestro channel; ledger in Slack, design docs in git; dropped server, queued offline writes and the read-only mirror; settled #459. Removed sub-features: old F1 Team server and machine access (#446), old F9 Queued offline writes (#455), old F10 Read-only repository mirror (#456). Removed tasks: #459 settled, #461 obsolete. #458 and #460 stay, rewritten as the Slack setup guide and the fake Slack fixture.
