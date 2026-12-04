import { resolve } from "node:path";
import { stringify } from "yaml";
import { ROLE_PREAMBLE, taskPreamble } from "../inbox/framing.ts";
import { RATE_LIMITED, shellQuoteArgv, type Access, type Command, type CommandSpec, type ErrorKind, type Grants, type Parsed, type RuntimeAdapter, type Tokens } from "./runtime.ts";
import { toolLine } from "./view.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Json : undefined;
const num = (v: unknown): number => typeof v === "number" && Number.isFinite(v) ? v : 0;
const hook = (argv: string[]) => [{ hooks: [{ type: "command", command: shellQuoteArgv(argv) }] }];

function docsWrites(spec: CommandSpec): string[] {
  return spec.docsPaths.map((path) => {
    if (!path || path.split("/").includes("..")) throw new Error(`invalid docs path: ${path}`);
    const stripped = path.endsWith("/**") ? path.slice(0, -3) : path;
    const directory = !!stripped && !/[*?\[\]{}]/.test(stripped);
    return [directory ? "--write" : "--write-glob", resolve(spec.checkout, directory ? stripped : path)];
  }).flat();
}

function tokensFrom(usage: Json | undefined): Tokens {
  return { input: num(usage?.input_tokens), output: num(usage?.output_tokens) + num(obj(usage?.output_tokens_details)?.thinking_tokens),
    cache_read: num(usage?.cache_read_input_tokens), cache_write: num(usage?.cache_creation_input_tokens) };
}

const GROK_2_UNSUPPORTED = "maestro does not support grok 2.x workers yet: pin grok 1.x (for example `mise use -g grok@1.0.100`); see #420.";

export const grok: RuntimeAdapter = {
  name: "grok",
  promptCountsTowardContext: true,

  command(spec: CommandSpec): Command {
    if (!spec.agentFile) throw new Error("grok requires an agent file");
    const writes = spec.access === "docs" ? docsWrites(spec) : [];
    if (spec.access === "docs" && !spec.toolGuard?.length) throw new Error("grok docs access requires a tool guard");
    const hooks: Record<string, ReturnType<typeof hook>> = {};
    if (spec.inboxNudge) {
      hooks.PostToolUse = hook([...spec.inboxNudge, "--event", "PostToolUse"]);
      hooks.Stop = hook([...spec.inboxNudge, "--event", "Stop"]);
    }
    if (spec.agentEvent) hooks.SubagentStart = hook([...spec.agentEvent, "SubagentStart", "--detail-from-stdin"]);
    if (spec.access === "docs") hooks.PreToolUse = hook([...spec.toolGuard!, ...writes]);
    const front = {
      name: "maestro-worker",
      description: "Maestro worker",
      ...(spec.inbox ? { mcpServers: [spec.inbox.url
        // grok does not expand env references in headers, so the bearer comes from bearer_token_env_var (#299).
        ? { name: "maestro", url: spec.inbox.url, bearer_token_env_var: "MAESTRO_RUN_TOKEN", headers: { "X-Maestro-Checkout": spec.checkout } }
        : { name: "maestro", command: spec.inbox.node, args: [spec.inbox.main, "mcp", "--worker"] }] } : {}),
      ...(Object.keys(hooks).length ? { hooks } : {}),
    };
    const body = [spec.prompt, ...(spec.inbox ? [ROLE_PREAMBLE] : []), ...(spec.task ? [taskPreamble(spec.task.id)] : [])].join("\n\n");
    const brief = spec.resumeSession && spec.task ? `${taskPreamble(spec.task.id)}\n\n${spec.brief}` : spec.brief;
    const argv = ["grok", ...(spec.briefFile ? ["--prompt-file", spec.briefFile] : ["-p", brief]),
      "--output-format", "streaming-messages-json", "-m", spec.model, "--permission-mode", "dontAsk",
      "--agent", spec.agentFile, "--sandbox", spec.access === "read" ? "read-only" : "workspace"];
    if (spec.resumeSession) argv.push("-r", spec.resumeSession);
    const disallowed = spec.access === "read"
      ? ["write", "search_replace", "run_terminal_command", "hashline_edit", "Delete", "StrReplace", "EditNotebook", "write_file", "spawn_subagent", "image_gen", "image_edit", "workflow"]
      // The shell stays allowed for docs, as on every other runtime: docs roles (qa) must run tests (#143).
      // The hook cannot confine shell writes; weakerConfinement says so.
      : spec.access === "docs" ? ["spawn_subagent", "image_gen", "image_edit", "workflow"] : [];
    if (disallowed.length) argv.push("--disallowed-tools", disallowed.join(","));
    if (spec.inbox) {
      const names = ["ask", "inbox", "send", ...(spec.grants.issues ? ["search", "get", "create", "update", "link", "unlink", "comment", "relations"].map((n) => `issue_${n}`) : []),
        ...(spec.qaResult ? ["qa_result"] : []),
        ...(spec.task ? ["tasks", "claim", "update_task", "add_task"] : [])];
      for (const name of names) argv.push("--allow", `MCPTool(maestro__${name})`);
    }
    const env = Object.fromEntries(["CLAUDE_HOOKS", "CLAUDE_MCPS", "CLAUDE_AGENTS", "CLAUDE_SKILLS", "CLAUDE_RULES", "CURSOR_HOOKS", "CURSOR_MCPS"].map((x) => [`GROK_${x}_ENABLED`, "0"]));
    return { argv, env, files: [{ path: spec.agentFile, content: `---\n${stringify(front)}---\n${body}\n` }] };
  },

  parse(jsonl: string): Parsed {
    let model: string | undefined;
    let sessionId: string | undefined;
    let isError = true;
    let result = "";
    let tokens = tokensFrom(undefined);
    let neverStarted = false;
    for (const line of jsonl.split("\n")) {
      let ev: Json | undefined;
      try { ev = obj(JSON.parse(line)); } catch { continue; }
      if (!ev) continue;
      if (ev.type === "system" && ev.subtype === "init") {
        if (typeof ev.model === "string") model = ev.model;
        if (typeof ev.session_id === "string") sessionId = ev.session_id;
      } else if (ev.type === "result") {
        if (typeof ev.session_id === "string") sessionId = ev.session_id;
        isError = ev.is_error !== false;
        result = typeof ev.result === "string" && ev.result ? ev.result : Array.isArray(ev.errors) ? ev.errors.filter((x): x is string => typeof x === "string").join("\n") : "";
        tokens = tokensFrom(obj(ev.usage));
        // No turn, no model time and no tokens: the session never reached the model.
        neverStarted = ev.num_turns === 0 && num(ev.duration_api_ms) === 0 && Object.values(tokens).every((n) => n === 0);
      }
    }
    let errorKind: ErrorKind | undefined;
    if (isError) {
      if (/unknown model id|couldn't set model/i.test(result)) errorKind = "model_unavailable";
      else if (RATE_LIMITED.test(result)) errorKind = "rate_limited";
      else if (/context.window|context.length|context exceeded/i.test(result)) errorKind = "context_exceeded";
      // A session that never started did no work, so another tier can take the run
      // instead of this runtime failing every dispatch the same way (#420).
      else if (neverStarted) errorKind = "model_unavailable";
      // grok 2.x runs headless prompts on its background service, which refuses --agent; the
      // agent file is the only way 1.x takes the MCP server, hooks and prompt (#420).
      if (/background service does not support --agent/i.test(result)) result += `\n${GROK_2_UNSUPPORTED}`;
    }
    return { isError, result, tokens, ...(model ? { model } : {}), ...(sessionId ? { sessionId } : {}), ...(errorKind ? { errorKind } : {}) };
  },

  view(event: unknown): string[] {
    const ev = obj(event);
    if (ev?.type !== "assistant") return [];
    const content = obj(ev.message)?.content;
    if (!Array.isArray(content)) return [];
    const lines: string[] = [];
    for (const item of content) {
      const block = obj(item);
      if (block?.type === "text" && typeof block.text === "string") lines.push(block.text);
      else if (block?.type === "tool_use" && typeof block.name === "string") lines.push(toolLine(block.name, block.input));
    }
    return lines;
  },

  canProvide(_access: Access, grants: Grants): boolean { return grants.writable.length === 0; },
  weakerConfinement(access: Access): string | null {
    const limits = "workspace temp directories remain writable, and network: false is not enforced for child processes";
    return access === "docs" ? `grok docs confinement is tool-level through a PreToolUse hook, not kernel-level, and docs can still write through the shell; ${limits}` :
      access === "write" ? `grok ${limits}` : null;
  },
  grantWarning(grants: Grants): string | null {
    const warnings = [
      grants.network ? "grok cannot restrict network; workspace child processes have network access regardless" : null,
      grants.host_commands?.length ? "grok ignores host_commands because its workspace sandbox reaches host localhost without the grant" : null,
    ].filter((warning): warning is string => warning !== null);
    return warnings.length ? warnings.join("; ") : null;
  },
};
