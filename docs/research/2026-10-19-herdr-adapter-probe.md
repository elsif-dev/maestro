# herdr adapter live probe (herdr 0.9.1, 2026-10-19)

Probed against an isolated server (`herdr --session miestro-probe server`),
every call with stdin closed (`</dev/null`) unless noted. The probe server was
stopped at the end (`herdr --session miestro-probe server stop`, exit 0, then
`pane list` returned `server_not_running`). Scratch files: the session
scratchpad `herdr-probe/`. Login shell: `getent passwd $USER | cut -d: -f7`
and `$SHELL` both print `/usr/bin/bash`.

## 1. Error JSON: stream, exit code, code strings

Error JSON goes to **stderr only**. stdout is empty. Exit code is 1.

| Case | Command | `error.code` |
|---|---|---|
| missing pane | `herdr --session miestro-probe pane get nope` | `pane_not_found` |
| missing tab | `... tab get nosuchtab` | `tab_not_found` |
| missing workspace | `... tab list --workspace nosuch` (also `pane list --workspace nosuch`, `tab create --workspace nosuch ...`, `workspace get nosuch`) | `workspace_not_found` |
| no server | `herdr --session miestro-none pane list` | `server_not_running` |

Exact stderr lines:

```
{"error":{"code":"pane_not_found","message":"pane nope not found"},"id":"cli:pane:get"}
{"error":{"code":"tab_not_found","message":"tab nosuchtab not found"},"id":"cli:tab:get"}
{"error":{"code":"workspace_not_found","message":"workspace nosuch not found"},"id":"cli:tab:list"}
{"id":"cli:pane:list","error":{"code":"server_not_running","message":"no herdr server is running at /home/fugufish/.config/herdr/sessions/miestro-none/herdr.sock; run `herdr session attach miestro-none` to start or attach it"}}
```

`pane close w2:p1` on an already-closed pane: exit 1, `pane_not_found` on
stderr. Not every failure is JSON: `pane report-agent ... --state bogus`
prints a plain line to stderr, `Error: Custom { kind: Other, error: "invalid
pane agent state: bogus (expected idle, working, blocked, or unknown)" }`,
exit 1. A CLI usage error (`notification show -x`) prints `unknown option: -x`
and exits 2.

## 2. `--session` with a minimal env

`env -i HOME=$HOME PATH=$PATH herdr --session miestro-probe workspace list`
returned the workspace list, exit 0. Same env with `--session miestro-none`
returned `server_not_running`, exit 1. So `--session` needs only `HOME` and
`PATH` (the socket is under `$HOME/.config/herdr/sessions/<s>/herdr.sock`).

## 3. Filtering and tab shape

- `pane list --workspace w1` returned only `w1:*` panes; `pane list
  --workspace w2` returned only `w2:p1`. Unfiltered `pane list` returned all.
- `tab list` without `--workspace` returns every workspace's tabs;
  `tab list --workspace <ws>` filters.
- Tab shape (array `.result.tabs`, in tab order, `number` is the 1-based
  position):

```
{"agent_status":"unknown","focused":true,"label":"1","number":1,"pane_count":2,"tab_id":"w1:t1","workspace_id":"w1"}
{"agent_status":"unknown","focused":false,"label":"second","number":2,"pane_count":1,"tab_id":"w1:t2","workspace_id":"w1"}
{"agent_status":"unknown","focused":false,"label":"third","number":3,"pane_count":1,"tab_id":"w1:t3","workspace_id":"w1"}
```

- A new workspace's first tab has label `"1"` (a number string, not empty).
  `tab create` returns `.result.tab` and `.result.root_pane`.
- IDs are `w<N>`, `w<N>:t<N>`, `w<N>:p<N>`.
- `pane list` entries carry `terminal_id`, `tab_id`, `workspace_id`, `cwd`.

## 4. Text that starts with `-`

`pane rename <pane> <label>|--clear`:

| Command | Result |
|---|---|
| `pane rename w2:p1 -- --clear` | label set to the literal `-- --clear` (the `--` is NOT an end-of-options marker; it is part of the label) |
| `pane rename w2:p1 --clear` | clears the label (no `label` key afterwards) |
| `pane rename w2:p1 -x` | label `-x` (works literally, no `--` needed) |
| `pane rename w2:p1 --foo` | label `--foo` |
| `pane rename w2:p1 -- -x` | label `-- -x` |
| `pane rename w2:p1 --clear x` | label `--clear x` |
| `pane rename w2:p1 a b` | label `a b` (extra args joined with a space) |

So for a pane label: pass it as a positional with no `--`; only the exact
string `--clear` is special (it clears).

`notification show <title> [--body TEXT] [--position ...] [--sound ...]`
(exit codes in the order observed):

| Command | Result |
|---|---|
| `notification show -- -x --body --y` | exit 2, `unknown option: -x` (`--` is not honoured) |
| `notification show -- -x --body=--y` | exit 2, `unknown option: -x` |
| `notification show "-x" --body "--y"` | exit 0 (title first, `-x` accepted as the title; body `--y` accepted) |
| `notification show hi --body=--y --sound none` | exit 2, `unknown option: --body=--y` (`=` form unsupported) |
| `notification show -- -x --body "--y" --sound none` | exit 2, `unknown option: -x` |
| `notification show hi --body "--y" --sound none` | exit 0 |
| `notification show " -x" --body "-b" --sound none`, and titles `"- x"`, `"-"`, `"--"` | exit 0 |
| `notification show --body "-b" "-x" --sound none` | exit 2, `unknown option: -b` (options before the title: the dash value is parsed as an option) |

Established:

- Put the title first and pass it directly, with no `--`. A title that starts
  with `-` is accepted in that position. A leading `--` (end-of-options) is
  rejected, so never emit it.
- A body that starts with `-` is accepted as the separate argument after
  `--body` when the title came first. `--body=...` is not supported.
- Do not put `--body` before the title.
- The probe server had notifications disabled, so every accepted call
  returned `{"reason":"disabled","shown":false,"type":"notification_show"}`,
  exit 0. Whether the text is displayed literally could not be observed.

## 5. `pane run` with a path containing a space and a quote

Panes run the user's login shell (`/usr/bin/bash`). `pane run` prints the
command into the pane, runs it, and returns exit 0.

- `herdr --session miestro-probe pane run w2:p2 "exec sh '<dir>/d x/a.sh'"`
  (path contains a space): the pane showed `RAN shell=<dir>/d x/a.sh args=0`,
  the script wrote its pid file, and after the script's 2 s sleep ended the
  pane was gone (`pane get` gave `pane_not_found`; `pane list` no longer had
  it).
- Path with a space and a single quote, escaped as `'\''`:
  `pane run w2:p3 "exec sh '<dir>/d x/it'\''s/b.sh'"`. The script ran with
  `$0` = `<dir>/d x/it's/b.sh` (the quote came through intact), and the pane
  closed on exit.
- `exec` makes the pane close when the process exits, as the spec says.

## 6. `report-agent` / `release-agent`

- `pane report-agent w2:p1 --source miestro --agent claude --state working`:
  exit 0, **no output**. `agent list` then has `{"agent":"claude",
  "agent_status":"working","pane_id":"w2:p1",...}`.
- `pane release-agent w2:p1 --source miestro --agent codex` (different
  agent): exit 0, no output, and the `claude` agent **stays** in `agent list`.
- `pane release-agent w2:p1 --source other --agent claude` (different
  source): exit 0, agent stays.
- `pane release-agent w2:p1 --source miestro --agent claude` (matching):
  exit 0, `agent list` is empty.
- Releasing again when nothing is reported: exit 0, no output.
- States `idle`, `blocked`, `unknown` and `working` are accepted and show in
  `agent_status`; `unknown` still lists the agent. An invalid state exits 1
  with the plain (non-JSON) message in section 1.

## stdin

No command blocked on an open stdin. With a pipe held open for 4 s
(`sleep 4 | herdr --session miestro-probe ...`), measured inside the
receiving shell: `pane list` 3 ms, `pane split` 6 ms,
`notification show` 3 ms. Closing stdin (`</dev/null`) is not required, but
harmless.

## Differences from the spec's facts table

1. Error JSON stream: the spec does not say; it is stderr only (stdout
   empty). Parse stderr for errors. Also add the codes `tab_not_found` and
   `workspace_not_found`.
2. Not every error is JSON: an invalid `--state` prints plain text, exit 1,
   and usage errors exit 2. `report-agent` and `release-agent` print nothing
   on success, so do not parse their stdout.
3. `pane rename`: no `--` handling is needed (and `--` would become part of
   the label). Only the exact label `--clear` clears.
4. `notification show`: `--` and `--body=...` do not work (exit 2). A title
   or body starting with `-` works only as a plain argument, title first,
   body as the separate argument after `--body`. The facts table does not
   cover this.
5. `release-agent` only removes the agent when both `--source` and `--agent`
   match the report; mismatches are silent no-ops (exit 0). This is
   consistent with the spec ("removes that agent") but means a wrong agent
   string leaves a stale agent.
6. The first tab of a new workspace has label `"1"`, and `tab list` returns
   all workspaces' tabs without `--workspace`.
7. No other spec fact contradicted. Confirmed unchanged: `pane run` with
   `exec` closes the pane, `pane_not_found` is exit 1, `server_not_running`
   is exit 1, a pane list entry has `terminal_id`.

The `HERDR_*` pane env vars and the "moved pane gets a new `pane_id`" fact
were not probed here.

## Live check (Task 6)

Run from the user's herdr session (`miestro`, workspace `w2`, pane `w2:p1`), `--mux herdr --detach`, the same brief for each (spawn one subagent, ask `continue?`, reply done), answered with `answer <id> --text yes`, then `wait --for 300` (exit 0).

| Run | Role / tier | Agent kind | Pane | States seen (10 s polling) |
|---|---|---|---|---|
| 20261020T021344-ts-writer-5471e1 | ts-writer / sonnet | claude | w2:p2 | working, blocked, working, removed |
| 20261020T021344-explorer-3faafe | explorer / luna | codex | w2:p3 | working, blocked, working, removed |
| 20261020T021345-explorer-fca93f | explorer / free-cloud | opencode | w2:p4 | working, blocked, working, removed |

- All three panes were in one new tab `w2:t2` with label `workers`, in the dispatcher's workspace `w2`. Per-pane labels did not show in `pane list` or `pane get` (no `label` key, so only the tab label is confirmed).
- While questions were open, each agent showed `blocked`; after answering they returned to `working`, then left `agent list` when the run ended. `idle` was not seen at the polling interval.
- When all runs ended, `pane list --workspace w2` returned only `w2:p1` and the `workers` tab was gone (herdr closes an empty tab).
- All three runs ended `done`.
- Notifications: the herdr server log shows `notification.show` calls (two during the asks, three when `wait` collected the reports). I could not see them on screen. A manual `notification show` afterwards returned `{"shown":false,"reason":"rate_limited"}`, so some may have been rate limited. Not treated as a failure.
- The user's own panes and tabs were not touched; nothing was closed by hand.
- Observed quirk: `miestro inbox` rejects `--cwd` (CLI usage error); it must run from the repo directory.
