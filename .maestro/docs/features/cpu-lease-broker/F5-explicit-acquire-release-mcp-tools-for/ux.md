# Explicit acquire/release MCP tools for agents
**Status:** Approved
**Feature:** F5 Explicit acquire/release MCP tools for agents (#190)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c669c34ae83a437a3d10d6630522b948be7f

## Flows

### Tool descriptions and input schemas

Use strict object schemas with no additional fields. Put the usage sequence in each tool's description, since agents may see a tool description without this UX document:

| Tool | Input schema | Draft tool description |
| --- | --- | --- |
| `lease_acquire` | `{ "command": "string" }` | Acquire capacity before running this heavy command yourself. Returns `granted` or `queued`; queued requests do not block this call. If queued, do not run the command; poll with `lease_poll` or cancel if you no longer need it. Run the command once only after grant, then call `lease_release` as soon as it ends. If the response was lost, repeat acquire with the same command to recover the same active id. Never hold one lease while waiting for another. |
| `lease_poll` | `{ "lease_id": positive safe integer }` | Check your own lease. While queued, poll about every 30 seconds or between other useful work; each poll costs an agent model turn. Cancel if the command is no longer needed. Run the command only after `granted`, once, and release immediately after it ends. A terminal state such as `cancelled`, `expired`, or `reclaimed` means do not run under that id. |
| `lease_cancel` | `{ "lease_id": positive safe integer }` | Remove your queued request when you no longer need the command. This works only while queued; if already granted, finish or stop the command as appropriate and call `lease_release`. A repeated cancel can recover its `cancelled` receipt after a lost response. |
| `lease_release` | `{ "lease_id": positive safe integer }` | Release your granted lease immediately after its command ends, including when the command failed. This works only for a granted lease; if queued, call `lease_cancel`. A repeated release can recover its `released` receipt after a lost response. |

Descriptions name the next action and preserve the exact response fields and error strings from the architecture. For queued results, `lease_position` is machine-wide and `lease_wait_s` is elapsed wait in seconds; these fields are absent once granted. MCP tool errors should retain the architecture's exact text and be rendered as errors, not JSON success objects.

### Acquire, run, release

Before running a heavy command directly, the controller or worker calls `lease_acquire` with exactly `{ "command": "<configured heavy command>" }`. The command is the normalized command identity used for sizing; callers cannot provide checkout, width, priority, or owner. An immediate grant returns `lease_id` and `state: "granted"`. The agent runs that command once, then calls `lease_release` immediately after it finishes, including when it fails. A successful release returns `state: "released"`. See [PRD F5](../../../prd/2026-11-07-cpu-lease-broker.md#f5-explicit-acquirerelease-mcp-tools-for-agents).

### Queue, poll, run, release

If acquire returns `state: "queued"`, the agent does not run the command. It polls with `{ "lease_id": <id> }` about every 30 seconds, or between other useful work; each poll costs the agent a model turn. `lease_poll` returns the current queued state with machine-wide `lease_position` and elapsed `lease_wait_s`, or returns `granted` when capacity becomes available. Only after the granted result does the agent run its command once and release immediately. If the command is no longer needed, call `lease_cancel` instead of continuing to poll.

### Cancel and terminal outcomes

Cancelling an owned queued request returns `cancelled`; a subsequent poll returns its retained terminal receipt. A poll may also return `expired` when its configured maximum wait elapsed, or `reclaimed` when the holder died. These are terminal states: do not run the command. Acquire again only if the work is still needed. Repeating release after a lost response returns the owner's `released` receipt; repeating cancel after a lost response returns `cancelled`. Repeating acquire for the same active command identity returns the same lease id and current state, so the agent can safely recover after losing that response.

### Errors and recovery

- `lease wider than capacity`: no row was created. Do not retry unchanged; inspect command sizing/capacity or choose a narrower command.
- `lease threshold unknown`: no row was created. Retry acquire after the probe or configured capacity is available.
- `lease unavailable to this owner`: the id is unknown, belongs to another owner, or its receipt expired. Check that the id came from this session's acquire; never guess another id.
- `lease already granted; call lease_release`: cancel cannot end a grant. Finish/stop the command as appropriate, then release.
- `lease is queued; call lease_cancel`: release cannot remove a waiter. Cancel the queued request.
- Empty command, database busy, or unverified holder identity: acquire failed and inserted no row. Correct the input or retry after the reported operational issue is resolved.

Never hold one lease while waiting to acquire another. A granted lease is only for the command currently being run; release it before any wait or additional acquisition. Same-identity concurrent work in one owner shares the existing lease and must wait for its release before acquiring again.

### Agent guidance placement and draft wording

Place this guidance in the Maestro dispatch skill and worker instructions, beside the rules for direct heavy-command execution. The tool descriptions should independently repeat the required sequence so an agent invoking tools without the skill still has enough context:

> Before running a heavy command yourself, call `lease_acquire` with its command string. If it returns `queued`, do not start the command; poll `lease_poll` with that id about every 30 seconds or between other useful work. Each poll costs an agent model turn. Call `lease_cancel` if you no longer need it. Run the command once only after `granted`. Call `lease_release` as soon as the command ends, even if it failed. Do not hold one lease while waiting for another. If an acquire response is lost, repeat the same command acquire; it returns the same active id. A lost release response can be retried with the same id.

## Screens and states

- Immediate grant and release (`mockups/immediate-grant.html`): acquire response, run-once instruction, and release receipt.
- Queue through grant (`mockups/queued-poll-granted.html`): queued acquire, queued poll with position/wait, then granted poll and release.
- Cancel queued work (`mockups/cancel-queued.html`): cancel response and terminal poll receipt.
- Lost response recovery (`mockups/retry-receipts.html`): same-identity acquire retry returns the active id; repeated release returns the owner's receipt.
- Ownership and admission errors (`mockups/errors.html`): unknown/foreign id shares one message; too-wide and unknown-threshold failures show their recovery action.
- Holder reclaimed (`mockups/reclaimed.html`): poll terminal receipt after holder death; command must not run on reclaimed result.
- Maximum wait expired (`mockups/expired.html`): queued request's poll returns `expired`; reacquire only if work remains necessary.

## Accessibility

Mockups use semantic headings, sections, ordered steps, and `pre` blocks for machine-readable JSON. They support system light and dark themes, preserve readable contrast, and communicate state using explicit words and JSON values rather than color or icons. Each failure or terminal state includes its next action in text. Queue position is identified as machine-wide, and elapsed wait is distinct from command duration. Tool names and required input fields are spelled out in prose so transcript readers can follow the interaction without relying on visual styling.

## Open questions

- Agent guidance placement is proposed for the Maestro dispatch skill and worker instructions; exact file ownership should be settled during implementation.
