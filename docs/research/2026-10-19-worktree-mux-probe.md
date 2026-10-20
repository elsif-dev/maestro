# Worktree probe (herdr 0.9.1, git, 2026-10-19)

Probed against an isolated server (`herdr --session maestro-probe server`,
started with every `HERDR_*` variable removed, stopped at the end with
`server stop`, exit 0), stdin closed. Throwaway repo in the session
scratchpad with one empty commit, worktree at `.maestro/worktrees/r1` on
branch `maestro/r1`. All scratch files were removed.

## herdr

| Fact | Command | Output |
|---|---|---|
| Opens the worktree as a new workspace. The id is `.result.workspace.workspace_id`. herdr adds a root tab labelled `1` holding a shell pane (`.result.root_pane`) whose cwd is the worktree. | `worktree open --path <wt> --cwd <main> --label '-x: "y"' --no-focus` | exit 0, `{"result":{"already_open":false,"root_pane":{…,"pane_id":"w2:p1","tab_id":"w2:t1","terminal_id":"term_…","workspace_id":"w2"},"tab":{"label":"1",…},"type":"worktree_opened","workspace":{"label":"-x: \"y\"","workspace_id":"w2","worktree":{"checkout_path":"<wt>","is_linked_worktree":true,…}},"worktree":{"branch":"maestro/r1","open_workspace_id":"w2",…}}}` |
| A label starting with `-` and containing quotes arrives verbatim when passed as the word after `--label`. | same | `"label":"-x: \"y\""` |
| Side effect: when the main checkout had no workspace, herdr also opened one for it (`w1`, label `repo`, focused). | `workspace list` afterwards | two workspaces |
| Opening an already-open path returns the same workspace and relabels it. | `worktree open` again, `--label again` | exit 0, `"already_open":true`, workspace `w2`, `"label":"again"` |
| Closing a workspace with a running process in a pane needs no confirmation. | `pane run w2:p1 "sleep 300"`, then `workspace close w2` | exit 0, `{"result":{"type":"ok"}}` |
| Closing an unknown workspace. | `workspace close w2` again | exit 1, stderr `{"error":{"code":"workspace_not_found","message":"workspace w2 not found"},"id":"cli:workspace:close"}` |

## git

| Fact | Command | Output |
|---|---|---|
| `git worktree add -b` works at `<main>/.maestro/worktrees/<id>`. | `git worktree add .maestro/worktrees/r1 -b maestro/r1` | exit 0 |
| An untracked symlink blocks removal. | `git worktree remove <wt>` with `node_modules_link` (symlink) present | exit 128, `fatal: '<wt>' contains modified or untracked files, use --force to delete it` |
| Ignored files alone (`dist/`, ignored via `info/exclude`) do not block removal. | the same, after deleting the symlink | exit 0, path gone |

## cmux

Not probed: this repo uses herdr (`multiplexer: herdr`), and spec 2.3 gives
cmux no worktree capability.
