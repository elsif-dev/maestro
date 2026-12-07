import { dirname, resolve } from "node:path";
import { ROLE_PREAMBLE, taskPreamble } from "../inbox/framing.ts";
import { RATE_LIMITED, shellQuoteArgv, type Access, type Command, type CommandSpec, type ErrorKind, type Grants, type Parsed, type RuntimeAdapter, type Tokens } from "./runtime.ts";
import { toolLine } from "./view.ts";

const MODEL_UNAVAILABLE = /issue with the selected model/i;
const CONTEXT_EXCEEDED = /prompt is too long/i;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function sandboxSettings(spec: CommandSpec): string {
  // NOTE: Claude's sandbox makes the cwd writable by default, so `read` and
  // `docs` must denyWrite the checkout. That denyWrite wins over an allowWrite
  // inside it (verified live, Claude Code 2.1.303), so docs-level Bash cannot
  // write docs_paths; docs are written with the Edit/Write tools instead.
  const runsDir = spec.testLogPath ? dirname(spec.testLogPath) : spec.briefFile ? dirname(spec.briefFile) : undefined;
  const denyWrite = (paths: string[]) => runsDir ? [...paths, runsDir] : paths;
  // A relative path in --settings has no settings file to anchor to, so anchor it here.
  const writable = spec.grants.writable.map((p) => resolve(spec.checkout, p));
  const gitPaths = spec.queueGitPaths ?? [];
  const gitdirs = gitPaths.map((p) => p.gitdir);
  const repositories = [...new Map(gitPaths.map((p) => [p.common, p])).values()];
  // The queue role's cwd is a read-only runtime dir under runsDir, not the main checkout:
  // allow only its validated owner worktrees plus /tmp, overriding the ordinary write-access
  // addition of spec.checkout, and deny the whole runs directory rather than the checkout.
  const filesystem: Record<string, string[]> =
    spec.grants.queue
      ? { allowWrite: [...(spec.queueWorktrees ?? []), "/tmp", ...gitdirs,
        ...repositories.flatMap((p) => [resolve(p.common, "objects"), resolve(p.common, "refs/heads"),
          resolve(p.common, "refs/remotes"), resolve(p.common, "logs/refs")])],
        denyWrite: [...(spec.runsDir ? [spec.runsDir] : []), ...repositories.flatMap((p) => [
          resolve(p.common, "refs/heads", p.defaultBranch), resolve(p.common, "refs/heads", `${p.defaultBranch}.lock`),
          resolve(p.common, "logs/refs/heads", p.defaultBranch), resolve(p.common, "config"),
          resolve(p.common, "hooks"), resolve(p.common, "HEAD"), resolve(p.common, "index"), resolve(p.common, "info"),
        ])] }
      : spec.access === "write"
        ? { allowWrite: [spec.checkout, ...writable], ...(runsDir ? { denyWrite: [runsDir] } : {}) }
        : spec.access === "docs"
          ? { allowWrite: [...spec.docsPaths], denyWrite: denyWrite([spec.checkout]) }
          : { allowWrite: [], denyWrite: denyWrite([spec.checkout]) };
  // Claude Code 2.1.33x no longer auto-allows sandboxed Bash unless this is explicit, and
  // --permission-prompts none then denies every command that asks, e.g. npm and node -e (#323).
  // allowUnsandboxedCommands: false keeps every auto-allowed command inside the sandbox.
  const sandbox: Json = { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, filesystem };
  // allowLocalBinding reaches host localhost on macOS only; on Linux a sandboxed
  // command's localhost is private, so host_commands run outside the sandbox
  // (code.claude.com/docs/en/sandboxing, "A command fails to reach a server on localhost").
  if (spec.grants.network) sandbox.network = { allowedDomains: ["*"], allowLocalBinding: true };
  const hostCommands = spec.grants.host_commands ?? [];
  if (hostCommands.length) sandbox.excludedCommands = hostCommands;
  // Excluded commands go through the permission flow, which --permission-prompts none denies.
  const queueAllows = spec.grants.queue ? (spec.queueWorktrees ?? []).flatMap((wt) => [
    `Read(//${wt.replace(/^\/+/, "")}/**)`, `Bash(git -C ${wt}:*)`,
  ]) : [];
  const permissions = hostCommands.length || queueAllows.length ? { allow: [...hostCommands.map((c) => `Bash(${c})`), ...queueAllows] } : undefined;
  const hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }[]> = {};
  const preToolUse: { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }[] = [];
  if (spec.leaseHook) {
    preToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: shellQuoteArgv(spec.leaseHook), timeout: 5 }] });
  }
  // A host command only escapes the sandbox when it is the whole Bash call, so deny wrapped calls
  // (pipes, redirects, chains, `cd`, env prefixes, `$(...)`) and let the worker retry it bare (#415).
  if (hostCommands.length && spec.hostGuard) {
    preToolUse.push({ matcher: "Bash", hooks: [{ type: "command",
      command: shellQuoteArgv([...spec.hostGuard, ...hostCommands.flatMap((c) => ["--command", c])]), timeout: 5 }] });
  }
  if (preToolUse.length) hooks.PreToolUse = preToolUse;
  if (spec.agentEvent) {
    hooks.SubagentStart = [{ hooks: [{ type: "command", command: shellQuoteArgv([...spec.agentEvent, "SubagentStart", "--detail-from-stdin"]) }] }];
  }
  if (spec.inboxNudge) {
    hooks.PostToolUse = [{ hooks: [{ type: "command", command: shellQuoteArgv([...spec.inboxNudge, "--event", "PostToolUse"]) }] }];
    hooks.Stop = [{ hooks: [{ type: "command", command: shellQuoteArgv([...spec.inboxNudge, "--event", "Stop"]) }] }];
  }
  return JSON.stringify({ sandbox, ...(permissions ? { permissions } : {}), ...(Object.keys(hooks).length ? { hooks } : {}) });
}

const quoted = (cmds: string[]) => cmds.map((c) => `\`${c}\``).join(", ");

function hostCommandsNote(cmds: string[]): string {
  return `These commands run outside the sandbox and can reach host services such as a database on localhost: ${quoted(cmds)}. ` +
    "Run each one on its own, as a single Bash call with no cd, &&, pipe, redirect or $(...): Maestro denies a wrapped call and it would stay sandboxed and cannot reach localhost. " +
    "The Bash tool already returns its stdout and stderr, so you need no `| tail`, `2>&1` or `> file`; the working directory is already the checkout, so no `cd` is needed.";
}

function accessFlags(spec: CommandSpec): string[] {
  switch (spec.access) {
    case "read":
      return ["--tools", "Read,Grep,Glob,Bash"];
    case "docs":
      return [
        "--tools", "Read,Grep,Glob,Bash,Edit,Write",
        "--allowedTools", spec.docsPaths.flatMap((p) => [`Edit(${p})`, `Write(${p})`]).join(","),
      ];
    case "write":
      return ["--permission-mode", "acceptEdits"];
  }
}

/**
 * Tracks whether a result event is the worker's final result (#352). A result is not final
 * while background tasks are pending: headless Claude stays alive and their notification starts
 * another turn. Nor is a successful zero-turn result: a resumed session replays a stale task
 * notification as an empty result before it reads the new prompt.
 */
function finalResultTracker(): (event: Json | undefined) => boolean {
  let pending = 0;
  return (ev) => {
    if (ev?.type === "system" && ev.subtype === "background_tasks_changed") {
      pending = Array.isArray(ev.tasks) ? ev.tasks.length : 0;
      return false;
    }
    if (ev?.type !== "result") return false;
    if (ev.is_error !== false) return true;
    return pending === 0 && ev.num_turns !== 0;
  };
}

function tokensFrom(usage: Json | undefined): Tokens {
  if (!usage) return { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  return {
    input: num(usage.input_tokens),
    output: num(usage.output_tokens) + num(obj(usage.output_tokens_details)?.thinking_tokens),
    cache_read: num(usage.cache_read_input_tokens),
    cache_write: num(usage.cache_creation_input_tokens),
  };
}

export const claude: RuntimeAdapter = {
  name: "claude",
  promptCountsTowardContext: true,

  command(spec: CommandSpec): Command {
    const hostCommands = spec.grants.host_commands ?? [];
    const notes = [...(hostCommands.length ? [hostCommandsNote(hostCommands)] : []), ...(spec.inbox ? [ROLE_PREAMBLE] : []), ...(spec.task ? [taskPreamble(spec.task.id)] : [])];
    const prompt = [spec.prompt, ...notes].join("\n\n");
    const argv = [
      "claude", "-p", "--model", spec.model, "--output-format", "stream-json", "--verbose",
      "--append-system-prompt", prompt, "--permission-prompts", "none",
      "--settings", sandboxSettings(spec), ...accessFlags(spec),
      // A headless worker that waits on a monitor or background task ends its turn instead (#352).
      "--disallowedTools", "Monitor",
    ];
    if (spec.inbox) {
      const allowedTools = [
        "mcp__maestro__ask", "mcp__maestro__inbox", "mcp__maestro__send",
        ...(spec.grants.issues ? ["search", "get", "create", "update", "link", "unlink", "comment", "relations"].map((name) => `mcp__maestro__issue_${name}`) : []),
        // The Bash lease hook denies covered commands without a lease, so a gated worker needs the lease tools (#314).
        ...(spec.leaseHook ? ["acquire", "poll", "cancel", "release"].map((name) => `mcp__maestro__lease_${name}`) : []),
        // Pre-allowed, or auto mode's classifier judges the totals record as a sign-off (#329).
        ...(spec.qaResult ? ["mcp__maestro__qa_result"] : []),
        ...(spec.task ? ["mcp__maestro__tasks", "mcp__maestro__claim", "mcp__maestro__update_task", "mcp__maestro__add_task"] : []),
        ...(spec.grants.queue
          ? ["merge_queue_identity", "merge_queue_next", "merge_queue_update", "dispatch", "wait", "stop", "pr_watch", "pr_merge", "pr_fetch", "pr_push", "worktree_status"].map((name) => `mcp__maestro__${name}`)
          : []),
      ];
      // Claude expands inline headers, but strips TOKEN names from headersHelper env.
      // See https://code.claude.com/docs/en/mcp.md, "Which variables a helper can read".
      const maestro = spec.inbox.url
        ? { type: "http", url: spec.inbox.url, headers: { Authorization: "Bearer ${MAESTRO_RUN_TOKEN}", "X-Maestro-Checkout": spec.checkout } }
        : { command: spec.inbox.node, args: [spec.inbox.main, "mcp", "--worker"], env: { MAESTRO_RUN_TOKEN: "${MAESTRO_RUN_TOKEN}" } };
      // S24 dogfood fallback: a 0600 per-run config file if inline header expansion fails.
      argv.push(
        "--mcp-config",
        JSON.stringify({
          mcpServers: {
            maestro,
          },
        }),
        "--strict-mcp-config",
        "--allowedTools",
        // The queue role's allowlist is one comma-joined argument, like docs' Edit/Write
        // list; other roles keep the historical one-tool-per-argv-item form.
        ...(spec.grants.queue ? [allowedTools.join(",")] : allowedTools),
      );
    }
    if (spec.grants.queue) {
      for (const wt of spec.queueWorktrees ?? []) argv.push("--add-dir", wt);
      argv.push("--disallowedTools", "Bash(gh:*)");
    }
    // Claude cannot read outside its cwd; a worktree cwd otherwise can't reach the runs
    // directory its own (over-100 KB) brief file lives in.
    if (spec.briefFile) {
      const runsDir = dirname(spec.briefFile);
      const toolPath = `//${runsDir.replace(/^\//, "")}/**`;
      argv.push("--disallowedTools", `Edit(${toolPath})`, `Write(${toolPath})`);
      argv.push("--add-dir", runsDir);
    } else if (spec.testLogPath) {
      const runsDir = dirname(spec.testLogPath);
      const toolPath = `//${runsDir.replace(/^\//, "")}/**`;
      argv.push("--disallowedTools", `Edit(${toolPath})`, `Write(${toolPath})`);
      argv.push("--add-dir", runsDir);
    }
    if (spec.resumeSession) argv.push("--resume", spec.resumeSession);
    const stdin = spec.briefFile ? `Read your brief from ${spec.briefFile}.` : spec.brief;
    // Claude Code 2.1.33x drops Bash's run_in_background and auto-backgrounding under this (#352).
    return { argv, env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" }, stdin };
  },

  parse(jsonl: string): Parsed {
    let model: string | undefined;
    let sessionId: string | undefined;
    let isError = true;
    let result = "";
    let tokens = tokensFrom(undefined);
    let first: Json | undefined;
    let final: Json | undefined;
    const isFinal = finalResultTracker();
    for (const line of jsonl.split("\n")) {
      if (!line.trim()) continue;
      let ev: Json | undefined;
      try {
        ev = obj(JSON.parse(line));
      } catch {
        continue; // truncated or corrupt line
      }
      if (!ev) continue;
      const finalHere = isFinal(ev);
      if (ev.type === "system" && ev.subtype === "init") {
        if (typeof ev.model === "string") model = ev.model;
        if (typeof ev.session_id === "string") sessionId = ev.session_id;
      } else if (ev.type === "result") {
        first ??= ev;
        if (finalHere) final ??= ev;
        const usage = tokensFrom(obj(ev.usage));
        tokens = {
          input: tokens.input + usage.input,
          output: tokens.output + usage.output,
          cache_read: tokens.cache_read + usage.cache_read,
          cache_write: tokens.cache_write + usage.cache_write,
        };
      }
    }
    // The first final result is the report; later notification turns cannot replace it (#132).
    const chosen = final ?? first;
    if (chosen) {
      if (typeof chosen.session_id === "string") sessionId = chosen.session_id;
      // No final result: the worker ended its turn waiting on background work, or was cut off.
      isError = final === undefined || chosen.is_error !== false;
      result = typeof chosen.result === "string" ? chosen.result : "";
    }
    let errorKind: ErrorKind | undefined;
    if (isError) {
      if (CONTEXT_EXCEEDED.test(result)) errorKind = "context_exceeded";
      else if (RATE_LIMITED.test(result)) errorKind = "rate_limited";
      else if (MODEL_UNAVAILABLE.test(result)) errorKind = "model_unavailable";
    }
    const out: Parsed = { isError, result, tokens };
    if (model !== undefined) out.model = model;
    if (sessionId !== undefined) out.sessionId = sessionId;
    if (errorKind) out.errorKind = errorKind;
    return out;
  },

  sessionEnd() {
    const isFinal = finalResultTracker();
    return (event: unknown) => isFinal(obj(event));
  },

  view(event: unknown): string[] {
    const ev = obj(event);
    if (ev?.type !== "assistant") return [];
    const content = obj(ev.message)?.content;
    if (!Array.isArray(content)) return [];
    const lines: string[] = [];
    for (const b of content) {
      const block = obj(b);
      if (block?.type === "text" && typeof block.text === "string") lines.push(block.text);
      else if (block?.type === "tool_use" && typeof block.name === "string") lines.push(toolLine(block.name, block.input));
    }
    return lines;
  },

  canProvide(access: Access, grants: Grants): boolean {
    // Under docs the checkout's denyWrite beats allowWrite, so writable grants would be silently unwritable.
    return !(access === "docs" && grants.writable.length > 0);
  },

  weakerConfinement(_access: Access): string | null {
    return null;
  },

  grantWarning(grants: Grants): string | null {
    const cmds = grants.host_commands ?? [];
    if (!cmds.length) return null;
    return `claude runs ${quoted(cmds)} outside its sandbox, with no filesystem or network limits, so they can reach host localhost`;
  },
};
