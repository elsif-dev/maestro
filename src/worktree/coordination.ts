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
Watch it with \`pr_watch\` until green or no_checks, fixing red checks per the skill's triage. Then call \`merge_queue_enqueue {report_to: <your ListAgents name>}\`. If it returns \`notify\`, SendMessage that session one line naming your PR. Then stay idle; do not commit or push until the queue messages you. If it returns a manual command, tell your user to run it.
On \`bounced\`, fix the reason, have the fix reviewed, and call \`merge_queue_enqueue\` again; it keeps your place.
If a bounce names a gate you cannot fix yourself (for example signoff or an open blocker), send the starting session and your user its detail, then watch with \`pr_watch {until: "merged"}\` and a long \`timeout_min\` for a human merge. Done means merged, not green.
If the PR is closed, the watch has an error or hits its timeout, or you abandon the work: message the starting session and your user, then stop.
Once merged, send ${target} one SendMessage with the branch, PR number and url, the queue's \`merge_sha\`, what landed, and test results.
If that session is not listed by ListAgents, tell your user instead.
As the very last action: \`git fetch origin\`, stop the worktree server if one is running (\`maestro serve --stop\`), and call \`remove_worktree\` on your own branch. It removes the worktree and branch first, then closes the workspace, which ends the session.`;
}

export function withCoordination(prompt: string, options: { reportTo?: string } = {}): string {
  const section = coordinationSection(options.reportTo);
  return prompt.includes(section) ? prompt : `${prompt}\n\n${section}`;
}
