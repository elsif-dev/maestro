import { ROLE_PREAMBLE, taskPreamble } from "../inbox/framing.ts";
import { RATE_LIMITED, shellQuoteArgv, type Access, type Command, type CommandSpec, type ErrorKind, type Grants, type Parsed, type RuntimeAdapter, type Tokens } from "./runtime.ts";
import { toolLine } from "./view.ts";

const MODEL_UNAVAILABLE = /is not supported/i;
const CONTEXT_EXCEEDED = /context_length_exceeded|out of room in the model's context window/i;
const PROFILE = "docsonly";
const READ_PROFILE = "readtmp";
/** The :read-only base leaves no temp dir, so mktemp fails; workspace-write allows both of these. */
const TEMP_DIRS = ['":slash_tmp"="write"', '":tmpdir"="write"'];

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
// A JSON string is also a valid TOML basic string, so quotes and backslashes cannot break out.
const q = (s: string): string => JSON.stringify(s);

/** A writable grant as a profile filesystem key; the schema keeps it relative and free of `..`. */
const normalizeWritable = (p: string): string => p.replace(/^\.\//, "").replace(/\/+$/, "");

/** A docs_paths entry as a profile filesystem key, or null when it is not expressible (a glob other than a trailing `/**`). */
function normalizeDocsPath(p: string): string | null {
  let s = p.replace(/(\/\*\*(\/\*)?)+$/, "").replace(/\/+$/, "");
  if (s.startsWith("./")) s = s.slice(2);
  if (s === "" || s === "." || /[*?[\]{}]/.test(s) || s.split("/").includes("..")) return null;
  return s;
}

const unexpressible = (paths: string[]): string[] => paths.filter((p) => normalizeDocsPath(p) === null);

/** `mode` is the sandbox mode, or null when a permission profile (in `overrides`) replaces it. */
function sandboxFlags(spec: CommandSpec): { mode: string | null; overrides: string[] } {
  // Plain `-s read-only` makes /tmp read-only too, so tests that mkdtemp cannot run (#112).
  if (spec.access === "read") {
    return { mode: null, overrides: [
      "-c", `default_permissions=${q(READ_PROFILE)}`,
      "-c", `permissions.${READ_PROFILE}.extends=":read-only"`,
      "-c", `permissions.${READ_PROFILE}.filesystem={${TEMP_DIRS.join(",")}}`,
    ] };
  }
  if (spec.access === "docs" && unexpressible(spec.docsPaths).length === 0) {
    const rel: string[] = [];
    const abs: string[] = [];
    for (const n of [...spec.docsPaths.map((p) => normalizeDocsPath(p)!), ...spec.grants.writable.map(normalizeWritable)]) {
      (n.startsWith("/") ? abs : rel).push(n);
    }
    const entries: string[] = [];
    if (rel.length) entries.push(`":workspace_roots"={${rel.map((p) => `${q(p)}="write"`).join(",")}}`);
    for (const p of abs) entries.push(`${q(p)}="write"`);
    entries.push(...TEMP_DIRS);
    const overrides = [
      "-c", `default_permissions=${q(PROFILE)}`,
      "-c", `permissions.${PROFILE}.extends=":read-only"`,
      "-c", `permissions.${PROFILE}.filesystem={${entries.join(",")}}`,
    ];
    // UNVERIFIED: the profile's network key; only the no-network case was run (verification notes).
    if (spec.grants.network) overrides.push("-c", `permissions.${PROFILE}.network.enabled=true`);
    return { mode: null, overrides };
  }
  return { mode: "workspace-write", overrides: [] };
}

function grantFlags(grants: Grants): string[] {
  const out: string[] = [];
  if (grants.network) out.push("-c", "sandbox_workspace_write.network_access=true");
  if (grants.writable.length) out.push("-c", `sandbox_workspace_write.writable_roots=[${grants.writable.map(q).join(", ")}]`);
  return out;
}

function tokensFrom(usage: Json | undefined): Tokens {
  if (!usage) return { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  const cacheRead = num(usage.cached_input_tokens);
  const cacheWrite = num(usage.cache_write_input_tokens);
  return {
    input: num(usage.input_tokens) - cacheRead - cacheWrite,
    output: num(usage.output_tokens) + num(usage.reasoning_output_tokens),
    cache_read: cacheRead,
    cache_write: cacheWrite,
  };
}

export const codex: RuntimeAdapter = {
  name: "codex",
  promptCountsTowardContext: true,

  command(spec: CommandSpec): Command {
    const { mode, overrides } = sandboxFlags(spec);
    const sandbox = mode === null ? overrides : spec.resumeSession ? ["-c", `sandbox_mode=${q(mode)}`] : ["-s", mode];
    // With a daemon URL the worker joins the shared daemon over streamable HTTP; codex reads the bearer
    // from MAESTRO_RUN_TOKEN itself (#299). Without one it falls back to a per-run stdio server.
    const server = spec.inbox?.url
      ? [
          "-c", `mcp_servers.maestro.url=${q(spec.inbox.url)}`,
          "-c", 'mcp_servers.maestro.bearer_token_env_var="MAESTRO_RUN_TOKEN"',
          "-c", `mcp_servers.maestro.http_headers={"X-Maestro-Checkout"=${q(spec.checkout)}}`,
        ]
      : spec.inbox
        ? [
            "-c", `mcp_servers.maestro.command=${q(spec.inbox.node)}`,
            "-c", `mcp_servers.maestro.args=[${[spec.inbox.main, "mcp", "--worker"].map(q).join(",")}]`,
            "-c", 'mcp_servers.maestro.env_vars=["MAESTRO_RUN_TOKEN"]',
          ]
        : [];
    const inboxFlags = spec.inbox ? [...server, "-c", 'mcp_servers.maestro.default_tools_approval_mode="approve"'] : [];
    const rest = [
      // Grants render only under sandbox_workspace_write; a profile carries its own.
      ...(mode === null ? [] : grantFlags(spec.grants)),
      ...inboxFlags,
      "-c", 'approval_policy="never"', "--skip-git-repo-check", "--ignore-user-config",
      "--enable", "hooks", "--dangerously-bypass-hook-trust",
      ...(spec.agentEvent ? ["-c", `hooks.SubagentStart=[{hooks=[{type="command",command=${q(shellQuoteArgv([...spec.agentEvent, "SubagentStart", "--detail-from-stdin"]))}}]}]`] : []),
      ...(spec.inboxNudge ? [
        "-c", `hooks.PostToolUse=[{hooks=[{type="command",command=${q(shellQuoteArgv([...spec.inboxNudge, "--event", "PostToolUse"]))}}]}]`,
        "-c", `hooks.Stop=[{hooks=[{type="command",command=${q(shellQuoteArgv([...spec.inboxNudge, "--event", "Stop"]))}}]}]`,
      ] : []),
      "-",
    ];
    const brief = spec.briefFile ? `Read your brief from ${spec.briefFile}.` : spec.brief;
    const prompt = [spec.prompt, ...(spec.inbox ? [ROLE_PREAMBLE] : []), ...(spec.task ? [taskPreamble(spec.task.id)] : [])].join("\n\n");
    if (spec.resumeSession) {
      return { argv: ["codex", "exec", "resume", spec.resumeSession, "--json", "-m", spec.model, ...sandbox, ...rest], env: {},
        stdin: spec.task ? `${taskPreamble(spec.task.id)}\n\n${brief}` : brief };
    }
    return { argv: ["codex", "exec", "--json", "-m", spec.model, ...sandbox, ...rest], env: {}, stdin: `${prompt}\n\n${brief}` };
  },

  parse(jsonl: string): Parsed {
    let sessionId: string | undefined;
    let isError = true;
    let result = "";
    // Every error and turn.failed message, so an earlier agent message never decides the error kind.
    let failure = "";
    let tokens = tokensFrom(undefined);
    for (const line of jsonl.split("\n")) {
      if (!line.trim()) continue;
      let ev: Json | undefined;
      try {
        ev = obj(JSON.parse(line));
      } catch {
        continue; // truncated or corrupt line
      }
      if (!ev) continue;
      switch (ev.type) {
        case "thread.started":
          if (typeof ev.thread_id === "string") sessionId = ev.thread_id;
          break;
        case "item.completed": {
          const item = obj(ev.item);
          if (item?.type === "agent_message" && typeof item.text === "string") result = item.text;
          break;
        }
        case "turn.completed":
          isError = false;
          tokens = tokensFrom(obj(ev.usage));
          break;
        case "error":
          isError = true;
          if (typeof ev.message === "string") { result = ev.message; failure += `${ev.message}\n`; }
          break;
        case "turn.failed": {
          isError = true;
          const m = obj(ev.error)?.message;
          if (typeof m === "string") {
            failure += `${m}\n`;
            if (!result) result = m;
          }
          break;
        }
      }
    }
    let errorKind: ErrorKind | undefined;
    if (isError) {
      if (CONTEXT_EXCEEDED.test(failure)) errorKind = "context_exceeded";
      else if (RATE_LIMITED.test(failure)) errorKind = "rate_limited";
      else if (MODEL_UNAVAILABLE.test(failure)) errorKind = "model_unavailable";
    }
    const out: Parsed = { isError, result, tokens };
    if (sessionId !== undefined) out.sessionId = sessionId;
    if (errorKind) out.errorKind = errorKind;
    return out;
  },

  view(event: unknown): string[] {
    const ev = obj(event);
    const item = obj(ev?.item);
    if (!ev || !item) return [];
    if (ev.type === "item.completed" && item.type === "agent_message") {
      return typeof item.text === "string" ? [item.text] : [];
    }
    if (ev.type !== "item.started" || typeof item.type !== "string") return [];
    if (item.type === "command_execution") return [toolLine("shell", item.command)];
    if (item.type === "file_change") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      return [toolLine("patch", changes.map((c) => `${obj(c)?.kind} ${obj(c)?.path}`).join(", "))];
    }
    return [toolLine(item.type, item.command)];
  },

  canProvide(access: Access, grants: Grants): boolean {
    return !(access === "read" && grants.network);
  },

  grantWarning(_grants: Grants): string | null {
    return null; // network_access shares the host network, so localhost is reachable sandboxed
  },

  weakerConfinement(access: Access, docsPaths?: string[]): string | null {
    if (access !== "docs") return null;
    if (!docsPaths) return "codex docs confinement depends on docs_paths; globs other than a trailing /** are not expressible and fall back to a writable workspace";
    const bad = unexpressible(docsPaths);
    if (bad.length === 0) return null;
    return `codex cannot confine docs to ${bad.map((p) => `"${p}"`).join(", ")} (not expressible in a permission profile); the whole workspace is writable`;
  },
};
