import type { Facts } from "./facts.ts";

export type Rule = { id: string; since: string; title: string; when(f: Facts): boolean; render(f: Facts): string };
const always = () => true;
export const LEGACY_RULE_IDS = ["worktrees", "dispatch", "roles", "tracker", "ports"] as const;
export const RULE_RENAMES: Record<string, string> = { "balance-agents": "tune" };

export const BRANCH_BUG_RULE =
  "Branch-only bugs are never filed. Before filing a bug, check whether it reproduces on main or its faulty code exists on main (`git merge-base` or `origin/main`); if unsure, treat it as branch-only. File bugs on main without extra confirmation; public `/maestro:report-bug` reports keep their dry run, preview and confirmation. The worktree's lead tracks branch-only bugs in its task tree (`task_add`) or a gitignored notes file under `.maestro/runs/`, and resolves or explicitly carries over each one before `pr_create` or merge. Workers report bugs to their controller, which decides.";

export const RULES: Rule[] = [
  { id: "worktrees", since: "0.1.0", title: "Worktrees", when: always, render: () => "Start every task, feature or bug in its own worktree with a controller session via `start_work` or `maestro start`. Do not work in the main checkout. Use `create_worktree` and `remove_worktree` to manage worktrees." },
  { id: "mcp-over-bash", since: "0.2.0", title: "MCP tools", when: always, render: () => "Prefer Maestro MCP tools over Bash or the CLI: `start_work`, `create_worktree`, `remove_worktree` for worktrees; `dispatch`, `wait`, `answer`, `resume`, `stop`, `status` for runs; `issue_*` for issues; `ports` for ports. Fall back only when no MCP tool covers the job or the server is unavailable." },
  { id: "dispatch", since: "0.1.0", title: "Dispatch", when: always, render: () => "From the worktree, call `dispatch`, then `wait` with pending run IDs until none remain. Use `inbox` and `answer` for questions, `send` for corrections, `resume` to continue, `stop` to end, and `status` and `costs` to inspect runs. Use native subagents only for read-only exploration under one minute." },
  { id: "routing", since: "0.2.0", title: "Routing", when: always, render: () => "Omit `--tier` unless the plan names a tier or model, or to escalate after a weak result. Tag reviews `reviews: <run_id>` to prefer another runtime." },
  { id: "model-rotation", since: "0.2.0", title: "Model rotation", when: (f) => f.modelRotation || f.billingModes.length > 0, render: (f) => `Roles rotate across their configured models; do not pin \`--model\`. Billing mode${f.billingModes.length ? ` (${[...new Set(f.billingModes)].join(", ")})` : ""} shapes cost reports.` },
  { id: "tune", since: "0.2.0", title: "Budget tuning", when: (f) => f.billingModes.includes("subscription"), render: () => "When subscription budgets are uneven, run `/maestro:tune` to review and rebalance runtime shares." },
  { id: "roles", since: "0.1.0", title: "Roles", when: always, render: (f) => `Use this project's roles: ${f.roles.map((r) => `\`${r}\``).join(", ") || "none configured"}. Review each diff with \`git diff\`${f.roles.includes("reviewer") ? " and the `reviewer` role" : ""}.` },
  { id: "testing", since: "0.2.0", title: "Testing", when: always, render: (f) => `Run the full suite with \`${f.testCommand}\`.${f.roles.includes("qa") ? " Before the PR, dispatch `qa` on the cheapest cloud tier to run it once." : ""}` },
  { id: "workflow", since: "0.2.0", title: "Feature workflow", when: (f) => f.roles.includes("pm"), render: (f) => `Use \`/maestro:idea\` → \`/maestro:prd\` → \`/maestro:feature-start\`${f.roles.includes("ux-designer") ? "; run `/maestro:ux-review` before the PRD" : ""}.` },
  { id: "finish", since: "0.2.0", title: "Finish", when: (f) => f.tracker === "github", render: (f) => `Use \`/maestro:pull-request\` (\`pr_create\`), then \`pr_watch\` and \`pr_merge\` with its gates${f.signoffUrl ? "; use `/maestro:signoff` when signoff is required" : ""}. Notify the starter, then call \`remove_worktree\` on your own branch last.` },
  { id: "tracker", since: "0.1.0", title: "Tracker", when: (f) => f.tracker === "github", render: () => "Track tasks, bugs and features with `issue_create`, `issue_get`, `issue_search` and `issue_update` or `maestro issue`. Dispatch `triager` to file tickets; dispatch `pm` with `prioritise epic <ref>` for each ref in `needsPriority`." },
  { id: "task-tree", since: "0.2.0", title: "Task tree", when: always, render: () => "For multi-step work, use `task_tree_create`, `task_add` and `task_update`." },
  { id: "report-bug", since: "0.2.0", title: "Maestro bugs", when: always, render: () => "Report bugs in Maestro itself with `/maestro:report-bug` instead of the project tracker." },
  { id: "branch-bugs", since: "0.2.0", title: "Branch-only bugs", when: always, render: () => BRANCH_BUG_RULE },
  { id: "ports", since: "0.1.0", title: "Dynamic ports", when: (f) => f.services.length > 0, render: (f) => `Each worktree gets assigned ports for ${f.services.join(", ")}. In a worktree, read \`<NAME>_PORT\` from the environment or \`.env.worktree\` at the root. Never hard-code a default port. If a service has no assigned port, get one with the \`ports\` MCP tool or \`maestro ports <service>\` before starting it.` },
  { id: "multiplexer", since: "0.2.0", title: "Multiplexer", when: (f) => f.multiplexer !== "none", render: (f) => `Worktrees open as \`${f.multiplexer}\` workspaces. Use the configured multiplexer only.` },
];
