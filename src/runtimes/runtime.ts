import type { Access, Grants, Runtime } from "../config/schema.ts";
import type { Tokens } from "../costs/price.ts";

export type { Access, Grants, Runtime, Tokens };

export type ErrorKind = "model_unavailable" | "context_exceeded" | "rate_limited" | "provider_error" | "other";

/**
 * Capacity failures: rate limits, and an exhausted balance, credit or quota (HTTP 402).
 * Both fall back to another tier and put the runtime in its rate-limit cooldown.
 */
export const RATE_LIMITED = /rate[ _-]?limit|usage limit|hit your (usage )?limit|too many requests|quota exceeded|(?:error|status|http)(?: code)?\W{0,3}(?:429|402)\b|payment required|insufficient (?:balance|credits?|funds|quota)|(?:balance|credits?|quota) (?:is |are |has been |have been )?(?:exhausted|depleted|used up|too low)/i;

export type QueueGitPaths = { gitdir: string; common: string; defaultBranch: string };

export type CommandSpec = {
  /** The role's system prompt. */
  prompt: string;
  brief: string;
  /** Set when the brief is over 100 KB; the worker is told to read it from here. */
  briefFile?: string;
  model: string;
  access: Access;
  grants: Grants;
  resumeSession?: string;
  docsPaths: string[];
  checkout: string;
  /** Queue role only: this run's validated, realpath-checked owner worktrees, frozen for the drain. */
  queueWorktrees?: string[];
  /** Resolved linked-worktree Git metadata, validated with queueWorktrees at dispatch and retry. */
  queueGitPaths?: QueueGitPaths[];
  /** Queue role only: the runs directory to deny-write, since its cwd is a read-only runtime dir under it. */
  runsDir?: string;
  /** Attempt test log whose parent directory must be readable but not writable. */
  testLogPath?: string;
  /** Set when the worker inbox MCP server should be injected; `url` points it at the shared daemon instead of a stdio server. */
  inbox?: { node: string; main: string; url?: string };
  task?: { tree: string; id?: string };
  /** qa role only: the worker records its totals with qa_result, so the tool is pre-allowed. */
  qaResult?: boolean;
  /** Fixed argv prefix for this attempt's `_agent-event` command. */
  agentEvent?: string[];
  /** Fixed argv prefix for this attempt's `_inbox-pending` command. */
  inboxNudge?: string[];
  /** Fixed argv prefix for this attempt's Claude Bash lease hook. */
  leaseHook?: string[];
  /** Fixed argv prefix for the Claude host_commands PreToolUse guard. */
  hostGuard?: string[];
  /** Absolute path for this attempt's runtime agent definition. */
  agentFile?: string;
  /** Fixed argv prefix for the docs PreToolUse guard. */
  toolGuard?: string[];
};

/** Quote fixed argv for a hook command run by `sh -c`; payloads never enter this string. */
export const shellQuoteArgv = (argv: string[]): string => argv.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");

export type Command = { argv: string[]; env: Record<string, string>; stdin?: string; files?: { path: string; content: string }[] };

export type Parsed = {
  model?: string;
  sessionId?: string;
  isError: boolean;
  result: string;
  tokens: Tokens;
  errorKind?: ErrorKind;
  /** Set when the stream carried no token counts; run the adapter's export command after exit. */
  needsExport?: boolean;
};

export interface RuntimeAdapter {
  name: Runtime;
  /** `env` holds runtime-specific additions only. */
  command(spec: CommandSpec): Command;
  /** Tolerant of a truncated last line. */
  parse(jsonl: string): Parsed;
  view(event: unknown): string[];
  /** A per-attempt tracker, fed every stream event in order; true when the event is the worker's final result, which ends the session shortly after. */
  sessionEnd?(): (event: unknown) => boolean;
  canProvide(access: Access, grants: Grants): boolean;
  promptCountsTowardContext: boolean;
  /** Warning text for config check / report, or null when confinement is full. */
  weakerConfinement(access: Access, docsPaths?: string[]): string | null;
  /** Warning text for config check when these grants loosen confinement, or null. */
  grantWarning(grants: Grants): string | null;
}
