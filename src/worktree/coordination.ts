export const COORDINATION_SECTION = `## Coordinate with parallel work
Other tasks may run in sibling worktrees under .maestro/worktrees/, each with its own Claude controller session.
At the start and before merging, list worktrees with \`git worktree list\` and live sessions with \`ListAgents\`.
Check for overlap in files or area using branch names, specs, and \`git -C <worktree> diff --stat main...\`.
If work overlaps, use \`SendMessage\` to contact the session at its \`ListAgents\` address, agree who changes what, flag merge conflicts early, and tell your user.
Never edit another worktree or act on another session's behalf beyond messaging.`;

export function coordinationSection(reportTo?: string): string {
  const target = reportTo ?? "the session whose cwd is the main checkout, found with ListAgents";
  return `${COORDINATION_SECTION}\n\n## When you finish
The starting session is ${target}.
Before the PR, have the full suite run once by a light run instead of reading its log yourself: dispatch \`qa\` on the config's cheapest cloud tier, briefed to run the project's \`workflow.test_command\` once to completion (allow several minutes), edit nothing, and report pass/fail totals plus every failure's details. Send failures to \`dev\`, then repeat the check.
When the work is reviewed and green, open a PR with the maestro:pull-request skill (\`pr_create\`).
Watch it with \`pr_watch\` until green or no_checks, fixing red checks per the skill's triage. Then call \`merge_queue_enqueue {report_to: <your ListAgents name>}\`. Do not commit or push while the entry is queued or integrating. If enqueue returns a manual command, tell your user to run it; if it returns a configuration error, tell your user. Call \`merge_queue_wait {pr: <number>}\`; while it returns \`pending\`, call it again; if it returns a \`stacked_head\`, do not commit or push while queued, and follow its \`note\` before fixing a bounce. On \`merged\`, report the \`merge_sha\`; on \`bounced\`, fix the reason and next step, have the fix reviewed, and re-enqueue; on \`failed\`, report the reason. Stop polling on \`dequeued\`. If your session restarts while your PR is in the merge queue, call \`merge_queue_enqueue\` again with your new ListAgents name: it keeps the entry's place and refreshes \`report_to\`.
If a bounce names a gate you cannot fix yourself (for example signoff or an open blocker), send the starting session and your user its detail, then watch with \`pr_watch {until: "merged"}\` and a long \`timeout_min\` for a human merge. Done means merged, not green.
If the PR is closed, the watch has an error or hits its timeout, or you abandon the work: message the starting session and your user, then stop.
Once merged, send ${target} one SendMessage with the branch, PR number and url, the queue's \`merge_sha\`, what landed, and test results.
If that session is not listed by ListAgents, its name changed on a restart: send it to the session whose cwd is the main checkout, found with ListAgents; otherwise tell your user instead.
As the very last action: \`git fetch origin\`, stop the worktree server if one is running (\`maestro serve --stop\`), and call \`remove_worktree\` on your own branch. It removes the worktree and branch first, then closes the workspace, which ends the session.`;
}

export function withCoordination(prompt: string, options: { reportTo?: string } = {}): string {
  const section = coordinationSection(options.reportTo);
  return prompt.includes(section) ? prompt : `${prompt}\n\n${section}`;
}
