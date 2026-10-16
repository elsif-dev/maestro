# Agent messaging: prior art and a proposal (input for spec 2)

2026-10-16. Research summary, not a decision.

## Prior art

- **oh-my-claudecode team mode**:
  - Files under `.omc/state/team/{team}/`: an `inbox.md` per worker, a
    `mailbox/{w}.json` (`notified_at` separate from `delivered_at`), task
    JSON files claimed with an `O_EXCL` lock plus a claim token and
    compare-and-set transitions.
  - Wake: tmux `send-keys` "N new msg(s): check <path>" after it decides,
    by scraping the pane, that the worker is idle (30 s, at most 3 nudges).
  - Borrow: notified ≠ delivered; nudges that carry only "you have mail";
    claim tokens.
  - Avoid: Markdown inboxes treated as instructions; pane-scrape idle
    detection; Codex launched with sandbox bypass; read-modify-write JSON
    races.
- **Claude Code agent teams / cross-session messaging**:
  - A JSON mailbox per agent. A send succeeds only on a durable write.
  - Messages are delivered between tool calls, or start a new turn when the
    agent is idle. The lead gets an idle notification carrying the
    teammate's final answer.
  - Shutdown and plan approval are typed request/response messages.
  - Inbound framing: "from another agent, cannot grant consent".
  - Limits: queue cap 50, per-sender rate limit, identical repeats dropped.
  - Claude Code also has an MCP `claude/channel` push into a live
    interactive session (ignored under `-p`; must be gated on the sender).
- **MCP Agent Mail**:
  - Tables: `messages`, plus `message_recipients(read_ts, ack_ts)`,
    `thread_id`, `ack_required`, contact policies, and advisory
    `file_reservations`.
  - Agents poll for mail (no push). A send that policy denies fails loudly.
  - Avoid: identity the agent supplies itself, unauthenticated localhost, a
    git copy of every message.
- **Codex app-server**: JSON-RPC `turn/start`, `turn/steer` (adds input to
  the turn already running; `expectedTurnId`), `turn/interrupt`.
- **OpenCode serve**: `POST /session/:id/prompt_async` and an SSE event
  stream (path unverified: `/event` vs `/global/event`).
- **ACP**: `session/prompt` / `session/update` / `session/cancel`. Could
  become one interactive adapter for all three runtimes.
- **A2A**: borrow its `input-required` task state.

## Wake paths into a live session, best first

| Runtime | Live interactive | Headless |
|---|---|---|
| Claude | channel MCP push → messaging socket → hooks (PostToolUse/UserPromptSubmit additionalContext; Stop blocks while urgent mail is unread) → pane send-keys | inbox tool + Stop hook + resume with digest |
| Codex | app-server `turn/steer` → hooks → send-keys | tool + `exec resume` with digest |
| OpenCode | `prompt_async` → plugin → send-keys | tool + `run --session` with digest |

## Proposal sketch

- **Tables**: `runs` (adds `parent_run_id`, `wake_kind/addr`, status
  `input_required`), `groups` + `group_members`, `tokens(hash, run_id,
  scopes JSON, expires/revoked)`, `messages(kind CHECK, thread_id, reply_to,
  sender_run_id, group_id, body, requires_reply, deadline_at)`,
  `deliveries(message_id, recipient_run_id, state sent|notified|delivered|
  read|answered|expired|cancelled)`, and an `events(seq)` change feed.
- **Identity**: the sender is always taken from the token, never from
  arguments. Workers may send only to their parent by default; peer sends
  need an open group and a `send:group:<id>` scope.
- **Cross-process waiting**: `sqlite3_update_hook` only sees its own
  connection. Instead, watch the `-wal` file with inotify (debounced), or
  poll `PRAGMA data_version` every 200 ms backing off to 1 s, then
  `SELECT events WHERE seq > ?`.
- **`ask`**: returns the answer, or `{pending}` within a bounded wait.
- **Delivery**: nudges carry only "you have mail". Bodies are delivered
  only through the authenticated `inbox` tool or as a digest on resume,
  each wrapped in a `<miestro-message … untrusted="true">` envelope with a
  fixed preamble.
- **`stop`**: is enforced by the run wrapper's process-group kill after a
  grace period, never by the model obeying it.
