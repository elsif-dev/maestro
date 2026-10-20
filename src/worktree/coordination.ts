export const COORDINATION_SECTION = `## Coordinate with parallel work
Other tasks may run in sibling worktrees under .maestro/worktrees/, each with its own Claude controller session.
At the start and before merging, list worktrees with \`git worktree list\` and live sessions with \`ListAgents\`.
Check for overlap in files or area using branch names, specs, and \`git -C <worktree> diff --stat main...\`.
If work overlaps, use \`SendMessage\` to contact the session at its \`ListAgents\` address, agree who changes what, flag merge conflicts early, and tell your user.
Never edit another worktree or act on another session's behalf beyond messaging.`;

export function coordinationSection(reportTo?: string): string {
  const target = reportTo ?? "the session whose cwd is the main checkout, found with ListAgents";
  return `${COORDINATION_SECTION}\n\n## When you finish
When work is reviewed and green and ready to merge, already merged, or abandoned, send the main controller one message with SendMessage.
The main controller is ${target}.
Include the branch, head sha, what landed, test and typecheck results, merge state (ready to merge or already merged), and explicitly ask it to merge the work and/or remove the worktree and branch.
Never remove your own worktree; closing its workspace would end your session, so the main session does cleanup.
Do not merge into main yourself unless your user asks you to.
If that session is not listed by ListAgents, tell your user instead.`;
}

export function withCoordination(prompt: string, options: { reportTo?: string } = {}): string {
  const section = coordinationSection(options.reportTo);
  return prompt.includes(section) ? prompt : `${prompt}\n\n${section}`;
}
