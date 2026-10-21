import type { Facts } from "./facts.ts";

export type Conflict = { line: number; text: string; rule: string; suggestion: string };
export type LintRule = { id: string; group: "plugins" | "git-gh" | "ports-mux" | "workflow"; pattern: RegExp; when?(f: Facts): boolean; negatable: boolean; suggestion: string };

export const LINT_RULES: LintRule[] = [
  { id: "other-workflow", group: "plugins", pattern: /(?:superpowers:|\bbrainstorming\b|\bwriting-plans\b|\bsubagent-driven-development\b|\bexecuting-plans\b)/i, negatable: true, suggestion: "Use /maestro:idea, /maestro:prd and /maestro:feature-start." },
  { id: "spec-location", group: "plugins", pattern: /(?:new|future|write|create|put|save)[^\n]*docs\/superpowers\//i, negatable: true, suggestion: "Write new specs under .maestro/docs/." },
  { id: "git-worktree", group: "git-gh", pattern: /git\s+worktree\s+(?:add|remove)\b/i, negatable: true, suggestion: "Use start_work, create_worktree or remove_worktree." },
  { id: "gh-issue", group: "git-gh", pattern: /gh\s+issue\s+(?:create|edit|close)\b/i, when: (f) => f.tracker === "github", negatable: true, suggestion: "Use issue_* tools." },
  { id: "gh-pr", group: "git-gh", pattern: /gh\s+pr\s+(?:create|merge)\b/i, negatable: true, suggestion: "Use pr_create or pr_merge." },
  { id: "hardcoded-port", group: "ports-mux", pattern: /(?:localhost|127\.0\.0\.1):\d+|\bPORT=\d+\b/i, when: (f) => f.services.length > 0, negatable: true, suggestion: "Read <NAME>_PORT from .env.worktree or use ports." },
  { id: "wrong-mux", group: "ports-mux", pattern: /\b(?:cmux|herdr)\b/i, when: (f) => f.multiplexer !== "none", negatable: true, suggestion: "Use the configured multiplexer." },
  { id: "main-work", group: "workflow", pattern: /(?:work|commit|push)\s+(?:directly\s+)?(?:in|to|on)\s+(?:the\s+)?main\b/i, negatable: true, suggestion: "Work in a task worktree." },
  { id: "never-remove", group: "workflow", pattern: /never\s+remove\s+(?:your\s+|your\s+own\s+)?worktree/i, negatable: false, suggestion: "Remove your own worktree last with remove_worktree." },
  { id: "pin-tier", group: "workflow", pattern: /always\s+(?:pin|pass|set|use)[^\n]*--tier/i, negatable: true, suggestion: "Omit --tier by default." },
  { id: "bypass", group: "workflow", pattern: /--dangerously-bypass-approvals-and-sandbox|bypassPermissions|danger-full-access|--dangerously-skip-permissions/i, negatable: true, suggestion: "Remove approval bypass flags." },
];

const NEGATION = /\b(?:never|don't|do not|instead of|rather than|avoid|disabled|forbidden|prohibited|not allowed|isn't allowed|must not|should not|shouldn't|no longer|no one should|historically|used to)\b/i;
export function lint(text: string, facts: Facts): Conflict[] {
  let inBlock = false;
  const conflicts: Conflict[] = [];
  text.replaceAll("\r\n", "\n").split("\n").forEach((line, index) => {
    if (line.includes("<!-- maestro:begin")) { inBlock = true; return; }
    if (line.includes("<!-- maestro:end")) { inBlock = false; return; }
    if (inBlock) return;
    for (const rule of LINT_RULES) {
      if (rule.when && !rule.when(facts)) continue;
      if (rule.id === "wrong-mux") {
        const wrong = facts.multiplexer === "cmux" ? "herdr" : "cmux";
        if (!new RegExp(`\\b${wrong}\\b`, "i").test(line)) continue;
      } else if (!rule.pattern.test(line)) continue;
      if (rule.negatable && NEGATION.test(line)) continue;
      conflicts.push({ line: index + 1, text: line.trim(), rule: rule.id, suggestion: rule.suggestion });
    }
  });
  return conflicts;
}
