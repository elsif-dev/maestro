# Worktrees live verification (spec 2.3, 2026-10-19)

Run from a throwaway clone of `feat/worktrees` (its own `.maestro/maestro.db`
and the branch's config with `worktree_links: [node_modules]`, `node_modules`
symlinked from the main checkout), against the user's real herdr 0.9.1
session. Each worker was a `ts-writer` on `luna` (Codex `gpt-6-luna`), briefed
to create `live-check-<n>.txt`, run `npm run typecheck`, and list its root.

## Run 1 (herdr, two runs at once) — found a bug

Command: `node dist/cli/main.js dispatch ts-writer --detach --tier luna --label "live check <n>" --brief brief-<n>.md --cwd <clone>`, twice, then `wait`.

- Each run got its own herdr workspace (`ts-writer: live check 1`,
  `ts-writer: live check 2`), each on its own worktree. herdr also opened a
  workspace for the clone's main checkout, as the probe predicted.
- Each worker saw only its own file; `npm run typecheck` exited 0 through the
  linked `node_modules`.
- **Both finishes failed**: report `worktree` = `{"commit":null,"removed":false,"kept_reason":"The following paths are ignored by one of your .gitignore files:",…}`.
  `commitAll` excluded the link with an `:(exclude,top)node_modules` pathspec,
  and git refuses an add that names an ignored path (`node_modules` was in
  `.git/info/exclude`). Work was kept uncommitted, nothing lost.
- Fixed in `7c7bc5e`: stage with `git add -A`, then `git reset -q -- <link>`
  per link. Regression test added.

## Run 2 (herdr, two runs at once) — passed

Same commands on the fixed build (base `bb30895`).

| Run | Report `worktree` | Branch head |
|---|---|---|
| `…fbc613` | `{"commit":"a4ef80e…","removed":true}` | `a4ef80e maestro: ts-writer run 20261020T043645-ts-writer-fbc613: live check 1` + `Maestro-Run:` trailer; `live-check-1.txt` only |
| `…5259f7` | `{"commit":"b85f566…","removed":true}` | `b85f566 maestro: ts-writer run 20261020T043646-ts-writer-5259f7: live check 2` + trailer; `live-check-2.txt` only |

Both workspaces (`w8A`, `w8B`) were open during the runs and closed after;
`.maestro/worktrees/` was empty afterwards.

## Run 3 (`--mux none`) — passed

`dispatch ts-writer --mux none …`: report `{"commit":"5bdd482…","removed":true}`;
branch head `maestro: ts-writer run 20261020T043711-ts-writer-3592e6: live check 1`
with `live-check-1.txt` only; no herdr workspace opened; no worktree left.

## Cleanup

The clone, its branches and worktrees were deleted; the leftover herdr
workspaces for the clone were closed.
