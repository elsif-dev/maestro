# Task tree: live verification

Date: 2026-10-20. Branch `feat/task-tree`, CLI run from the worktree
(`node src/cli/main.ts`).

## Setup

- A scratch git project with this repo's `.maestro/config.yml` and roles,
  and its own `.maestro` store. The shared main-checkout store was not
  used, because that would apply this branch's unmerged migration to the
  database other sessions use.
- `task tree new "Live probe" --file plan.json` created tree `tt_cd19b46a`
  with tasks A (`t_2911333d`) and B (`t_4ade4506`).
- `dispatch explorer --tier free-cloud --mux none --task t_2911333d
  --detach` with the brief "Call the maestro `tasks` tool, then mark your
  task done with update_task and note 'probe'. Do nothing else."

Runtime and tier: OpenCode, tier `free-cloud`, model `opencode/big-pickle`,
$0, 36.6 s. The report had `"inbox": "ok"`.

## Results

**First `wait`** returned while the run was still pending, with **exit
code 5**:

```json
{
  "pending": ["20261020T200153-explorer-a49cac"],
  "questions": [],
  "tasks": [{
    "seq": 4, "tree_id": "tt_cd19b46a", "task_id": "t_2911333d",
    "actor": "20261020T200153-explorer-a49cac", "kind": "state",
    "from_state": "in_progress", "to_state": "done",
    "note": "<maestro-message id=\"e4\" kind=\"task\" from=\"20261020T200153-explorer-a49cac\" untrusted=\"true\">\nprobe\n</maestro-message>"
  }]
}
```

**Second `wait`** returned the `done` report with exit code 0. Its `tasks`
was `[]`, because the cursor had already advanced. The run's normal exit
released nothing, since its task was already `done`.

**`task tree show tt_cd19b46a`:**

```
Live probe (tt_cd19b46a)
[x] t_2911333d Probe task A @20261020T200153-explorer-a49cac (explorer)
[ ] t_4ade4506 Probe task B
```

**`status`** showed the run `done`, with `task: {id: t_2911333d, state: done}`.

## Conclusion

The injected `maestro-worker` server exposed the task tools inside
OpenCode's runtime. The worker read the tree and checked off its bound
task. The controller saw the change through `wait` (exit 5), with the
worker's note framed as untrusted. The tree stays open because task B is
still open.
