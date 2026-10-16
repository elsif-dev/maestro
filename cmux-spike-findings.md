# Spike: cmux-tui as Shin's multiplexer — findings

2026-10-16. Research only; no code changed. Probed against throwaway headless
sessions `shin-spike` and `shin-spike2` (both `--ephemeral`, both torn down);
the developer's `main` session was never touched.

## What is installed vs what upstream documents

- Installed: `cmux-tui 0.1.0`, build `f6085bbb` (2026-07-25), **protocol 9**,
  capabilities `attach-initial-size, workspace-registry-v1,
  provider-managed-workspace-authority-v2`.
- Upstream `main` (commits as of 2026-10-16) documents **protocol 12**, a
  "resource API v2" and a noun-first CLI (`cmux workspace list --json`), and
  calls the verb CLI and raw socket a "private implementation interface".
  cmux.com/docs/tui describes that newer surface, which is why it doesn't
  match the binary.
- The spec that matches this binary is
  `cmux-tui/spec/{commands,events,cli,plugins}.md` at `f6085bbb`. Per-verb
  `--help` doesn't exist; flags are in `spec/cli.md`'s verb table.

## Syntax and output

- `cmux [--session <name> | --socket <path>] [--json] <verb> --flag value`.
  Global flags go before or after the verb. `--json` works on every verb and
  prints the exact result object (stream verbs: one event per line).
- Plain output: create verbs print the new surface id; mutations print
  nothing; `list-workspaces` prints `workspace/screen/pane/tab k=v` lines.
- Exit codes: 0 ok, 1 server `ok:false` (message on stderr, e.g. `unknown
  surface 12`), 2 usage error, 3 no/refused socket. **Errors are free-text
  strings, no error codes** (herdr gives `pane_not_found`).
- Socket: `$XDG_RUNTIME_DIR/cmux-tui-<uid>/<session>.sock`, JSON lines
  (`{"id":1,"cmd":"identify"}` → `{"id":1,"ok":true,"data":{…}}`). Every
  verb is reachable raw, including CLI-less ones (`sidebar-plugin`,
  `create-workspace`, `create-terminal`).
- Model mapping: herdr *workspace → tab → pane* is cmux *workspace → screen →
  pane → tab*. herdr's "workers" **tab** is a cmux **screen**; a cmux **tab** is
  a placement inside one pane.

## Capability table

| Shin's herdr call | cmux equivalent (tested) | Verdict |
|---|---|---|
| `worktree open --path --cwd --label` | `run --new-workspace --key <uuid> --name <label> --cwd <path> -- $SHELL -l` → `{surface,pane,screen,workspace}` | **Works**, with caveat: `--key` must be a lowercase UUID (spec says any string), and a **closed workspace's key is tombstoned forever** ("tombstoned workspace key cannot be reused"). A `uuid5(path)` key breaks the second time a worktree name is reused. Workaround: random key, stored by Shin (e.g. in the worktree's `tmp/`). `new-workspace` has no `--cwd`. |
| `worktree list --cwd` (git-aware, closed workspaces) | `list-workspaces --json` (has `key`, `name`) | **Gap**: cmux knows nothing about git. Shin lists worktrees itself (`git worktree list`) and joins on its stored key. |
| `workspace close <id>` | `close-workspace --workspace <id>` | **Works**. It killed the claude process in the workspace (spec says views detach; in practice the PTY child died). |
| `workspace report-metadata --token k=v` (sidebar) | none. Options: `rename-workspace --name "feature-42 · :3400"` (works), or a sidebar plugin | **Gap / workaround**. A plugin is one server-wide PTY program set in `~/.config/cmux/cmux-tui.json`; it ran and rendered Shin's text (tested via `XDG_CONFIG_HOME` on `shin-spike2`), but it **replaces the whole built-in sidebar**, including the workspace list, and the config is per user, not per repo. Pull model, not push. |
| `tab list` / `tab create --label --cwd` (workers tab) | `apply-layout --workspace <id> --name workers --layout <json>` with leaves `{type:"leaf",cwd,command}` → `{screen, panes:[{pane,surface}]}`; or `new-screen` + `rename-screen` | **Works**; `apply-layout` is the better primitive (named screen, per-pane cwd and command, ids back in one call). `new-screen` gives no cwd (shell started in `$HOME`) and returns only `{surface}`. Finding the workers screen means scanning `list-workspaces` by screen name. |
| `pane split --direction right --cwd` | `split --pane <id> --dir right` → `{surface}` | **Partial**: no `--cwd` (shell in `$HOME`). Workaround: `run --pane <new> --cwd …` (adds a 2nd tab in that pane) or build the layout with `apply-layout`. |
| `pane run <pane> <cmd>` | `run --pane <id> --cwd <path> --name <n> -- argv…` | **Works**, but it creates a **new tab** in the pane rather than typing into the pane's shell. `send --text` + `send-key enter` is the type-into-shell form. |
| `pane rename` | `rename-pane` / `rename-surface` | Works (TUI shows tab names, not pane names). |
| `pane get` (liveness; `pane_not_found`) | `process-info --surface <id>` or scan `list-workspaces` | **Works**: a tab whose command exits is **reaped immediately** (no lingering `dead=true`), and the pane closes with its last tab. Gone = exit 1 + `unknown surface N` (string match). Exit status is not reported anywhere. |
| `agent start --kind --pane -- args` | `run --pane <id> --cwd … -- claude …` + `wait-for --pattern '❯' --timeout-ms 30000` | **Works** for claude (prompt matched in 1.4 s). No agent "kind": readiness is a per-runtime screen regex. |
| `agent prompt --wait --until working` | `send --text` + `send-key enter`, then `wait-for` a working pattern (`esc to interrupt`) | **Gap / workaround**. No built-in detection in this build: `list-agents` stayed empty through a full claude round-trip. The hook machinery (`cmux agent hook install`, claude/codex shims, `CMUX_TUI_HOOK`) is **upstream-only, not in 0.1.0**, and the PTY env has `CMUX_TUI_SOCKET` but **no surface id**, so an agent's own hook can't tell cmux which surface it is without Shin passing it in. `report-agent --surface --state working --source hook` itself works and shows in `list-agents`. |
| `agent list` | `list-agents --json` → `{surface,state,source,session,updated_at_ms}` | Works mechanically, but empty unless something reports. No agent names. |
| `status server` / detached `server` (ensure_server) | `ping` (0 up, 3 absent or refused) / `setsid cmux --headless --session <s> &` | **Works**. A SIGKILLed server's stale socket gives exit 3 "Connection refused" and a restart reclaims it. Durable state by default (`--state`, `--ephemeral` to opt out). |
| `integration status` | none in 0.1.0 (upstream: `cmux agent hook status`) | **Gap** until the upgrade. |
| — (new) notify | `notify --title --body --level --surface` → `{notification}`; also a `notification` event | Works. In-mux only (no desktop notification from a headless server). |
| — (new) subscribe | `subscribe --tree-events deltas` | Works: `tab-added`, `tab-closed` (with `dead`), `surface-exited`, `layout-changed`, `notification`, `client-detached` (one per CLI call — noisy). **No agent-state event** in 0.1.0 (spec's `agent-state-changed` example isn't emitted; `report-agent` produced nothing). `overflow` means resubscribe. |
| — (new) browser tab | `new-browser-tab --url … --pane <id>` | Works, even headless (launched Chrome, title read back). **Chrome outlived a SIGKILLed server** (orphaned until killed by hand). |

## Stability concerns

1. **Version churn.** 0.1.0 is protocol 9; upstream is at 12 three months
   later, with a new resource API and CLI, and calls this CLI/socket private.
   An adapter written now targets a surface upstream is moving away from.
   The features that matter most to Shin (agent hooks, shims) only exist past
   this build.
2. **Spec drift inside one build.** `run --key` is documented as any string
   but demands a UUID; `cli.md` shows an `agent-state-changed` event that
   `events.md` and the binary don't have.
3. **Tombstoned keys** make stable identity per worktree path impossible
   without Shin-owned state.
4. **String errors, no codes**: liveness checks would match `unknown surface`.
5. **Inherited environment**: the headless server's children inherit the
   environment of whoever started it (the claude spawned in the spike saw this
   session's `CLAUDE_CODE_CHILD_SESSION`). Shin would need to start the server
   from a clean env, as herdr's `ensure_server` already effectively does.
6. **Orphaned Chrome** after a server crash.
7. Focus: `new-screen`/`run` change the compatibility "active" defaults; the
   docs say attached frontends keep their own focus, but there's no
   `--no-focus` as in herdr. Not verified with an attached TUI.

## What Shin would gain

- `apply-layout` builds a whole workers screen in one call.
- `subscribe` can replace polling for pane death (`tab-closed`,
  `surface-exited`) — but `Dispatch::Watch` only needs existence, and runs are
  already tracked by `tmp/agents/<id>.{jsonl,pid,exit}`, so the win is small.
- `notify`, `wait-for`, `read-screen`/`read-scrollback`, browser tabs (e.g.
  the dashboard or sign-off pages beside a worker), `--ws`/`relay` for remote
  viewing.

## Recommendation

**Not worth an adapter spec yet.** On 0.1.0, cmux covers workspaces, layout,
run and liveness well, but the three things herdr does that Shin leans on are
gaps: agent start/prompt-accepted detection, git-worktree awareness, and a
push-style sidebar. Workarounds exist for each (screen regex or Shin-installed
hooks, Shin-side worktree/key state, workspace names or a full sidebar
plugin), but together they move herdr's work into Shin, against a protocol
upstream calls private and has already replaced.

Revisit when a cmux-tui release with protocol ≥ 12 ships on Linux: re-run
this spike against `cmux agent hook`, the shims, the resource API v2 CLI
(`workspace … --json`) and an agent-state event. If those close the agent
gap, a `Multiplexer` interface over `Shin::Dev::Herdr`'s ~20 methods with a
cmux adapter becomes a reasonable spec; cmux's notify and browser tabs could
also be used *beside* herdr without any adapter.
