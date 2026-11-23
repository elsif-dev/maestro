import { ROLE_PREAMBLE, taskPreamble } from "../inbox/framing.ts";
import { existsSync } from "node:fs";
import { dirname, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { RATE_LIMITED, type Access, type Command, type CommandSpec, type ErrorKind, type Grants, type Parsed, type RuntimeAdapter, type Tokens } from "./runtime.ts";
import { toolLine } from "./view.ts";

const CONTEXT_EXCEEDED = /context size has been exceeded/i;
const MODEL_UNAVAILABLE = /model is unavailable|model (?:is )?not (?:found|available|supported)/i;
const EXECUTE_HINT = "In OpenCode, call these tools through the execute tool, e.g. `await tools.maestro.ask({ body: \"...\" })`.";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function permissionJson(spec: CommandSpec, exists: (path: string) => boolean): string {
  const config: Json = {};
  const hasPlugin = spec.agentEvent || spec.inboxNudge;
  if (hasPlugin) {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const plugin = resolve(moduleDir, basename(dirname(moduleDir)) === "src" ? "../../dist/runtimes/opencode-plugin" : "opencode-plugin");
    if (exists(plugin)) config.plugin = [plugin];
  }
  switch (spec.access) {
    case "read":
      config.permission = { edit: "deny" };
      break;
    case "docs": {
      const edit: Record<string, string> = { "*": "deny" };
      for (const p of spec.docsPaths) edit[p] = "allow";
      // The shell stays allowed, as on every other runtime: docs roles (qa) must run tests (#136).
      // OpenCode has no sandbox to confine shell writes; weakerConfinement says so.
      config.permission = { edit };
      break;
    }
    case "write":
      break;
  }
  if (spec.inbox) {
    config.mcp = {
      servers: {
        // OpenCode substitutes {env:...}/{file:...} across the whole config text, so a checkout that
        // contains one cannot go in a header verbatim; that rare checkout keeps stdio (#299).
        maestro: spec.inbox.url && !/\{(?:env|file):/.test(spec.checkout)
          ? {
            type: "remote", codemode: true, url: spec.inbox.url,
            headers: { Authorization: "Bearer {env:MAESTRO_RUN_TOKEN}", "X-Maestro-Checkout": spec.checkout },
          }
          : {
            type: "local", codemode: true,
            command: [spec.inbox.node, spec.inbox.main, "mcp", "--worker"],
            environment: { MAESTRO_RUN_TOKEN: "{env:MAESTRO_RUN_TOKEN}" },
          },
      },
    };
  }
  return JSON.stringify(config);
}

/** Token counts in OpenCode's shape: `{input, output, reasoning, cache: {read, write}}`. */
function tokensFrom(t: Json | undefined): Tokens {
  const cache = obj(t?.cache);
  return {
    input: num(t?.input),
    output: num(t?.output) + num(t?.reasoning),
    cache_read: num(cache?.read),
    cache_write: num(cache?.write),
  };
}

export const opencode: RuntimeAdapter & {
  command(spec: CommandSpec, exists?: (path: string) => boolean): Command;
  /** The command that prints the session's JSON export; run after exit when `parse` set `needsExport`. */
  exportTokens(sessionId: string): Command;
  parseExport(json: string | unknown): Tokens;
} = {
  name: "opencode",
  promptCountsTowardContext: true,

  command(spec: CommandSpec, exists: (path: string) => boolean = existsSync): Command {
    const argv = ["opencode", "run", "--standalone", "--format", "json", "-m", spec.model, "--auto"];
    if (spec.resumeSession) argv.push("-s", spec.resumeSession);
    const env = {
      OPENCODE_CONFIG_CONTENT: permissionJson(spec, exists),
      ...(spec.agentEvent ? { MAESTRO_AGENT_EVENT: JSON.stringify(spec.agentEvent) } : {}),
      ...(spec.inboxNudge ? { MAESTRO_INBOX_NUDGE: JSON.stringify(spec.inboxNudge) } : {}),
    };
    const prompt = [spec.prompt, ...(spec.inbox ? [ROLE_PREAMBLE, EXECUTE_HINT] : []), ...(spec.task ? [taskPreamble(spec.task.id)] : [])].join("\n\n");
    if (spec.briefFile) {
      // `--` ends flag parsing (verified): the message is never a flag and -f cannot swallow it.
      argv.push("-f", spec.briefFile, "--", `${prompt}\n\nRead your brief from the attached file ${spec.briefFile}.`);
    } else {
      argv.push("--", spec.resumeSession ? (spec.task ? `${taskPreamble(spec.task.id)}\n\n${spec.brief}` : spec.brief) : `${prompt}\n\n${spec.brief}`);
    }
    return { argv, env };
  },

  parse(jsonl: string): Parsed {
    let sessionId: string | undefined;
    let seenStep = false;
    let errored = false;
    let finished = false;
    let sawText = false;
    let sawTokens = false;
    let result = "";
    let errorMessage = "";
    let errorBeforeStep = false;
    let rateLimited = false;
    let providerError = false;
    const tokens: Tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
    for (const line of jsonl.split("\n")) {
      if (!line.trim()) continue;
      let ev: Json | undefined;
      try {
        ev = obj(JSON.parse(line));
      } catch {
        continue; // truncated or corrupt line
      }
      if (!ev) continue;
      if (sessionId === undefined && typeof ev.sessionID === "string") sessionId = ev.sessionID;
      const part = obj(ev.part);
      switch (ev.type) {
        case "step_start":
          seenStep = true;
          break;
        case "text":
          if (typeof part?.text === "string") {
            result = part.text;
            sawText = true;
          }
          break;
        case "step_finish": {
          finished = true;
          const t = obj(part?.tokens);
          if (t) {
            sawTokens = true;
            const s = tokensFrom(t);
            tokens.input += s.input;
            tokens.output += s.output;
            tokens.cache_read += s.cache_read;
            tokens.cache_write += s.cache_write;
          }
          break;
        }
        case "error": {
          errored = true;
          if (!seenStep) errorBeforeStep = true;
          const err = obj(ev.error);
          const m = obj(err?.data)?.message ?? err?.message;
          if (typeof m === "string") errorMessage = m;
          rateLimited ||= err?.status === 429 || err?.status === 402 || err?.type === "provider.quota" || (typeof m === "string" && RATE_LIMITED.test(m));
          providerError ||= err?.type === "provider.unknown" || (typeof m === "string" && /finish_reason:?\s*error/i.test(m));
          break;
        }
      }
    }
    // v2 emits no step_finish for the final step, so a reply with no error also counts as finished.
    const isError = errored || !(finished || sawText);
    if (errored && errorMessage) result = errorMessage;
    let errorKind: ErrorKind | undefined;
    if (isError) {
      if (CONTEXT_EXCEEDED.test(result)) errorKind = "context_exceeded";
      else if (rateLimited || RATE_LIMITED.test(result)) errorKind = "rate_limited";
      else if (MODEL_UNAVAILABLE.test(result) || errorBeforeStep) errorKind = "model_unavailable";
      else if (providerError) errorKind = "provider_error";
    }
    const out: Parsed = { isError, result, tokens };
    if (sessionId !== undefined) out.sessionId = sessionId;
    if (errorKind) out.errorKind = errorKind;
    if (!isError && !sawTokens) out.needsExport = true;
    return out;
  },

  view(event: unknown): string[] {
    const ev = obj(event);
    const part = obj(ev?.part);
    if (ev?.type === "tool_use" && typeof part?.tool === "string") return [toolLine(part.tool, obj(part.state)?.input)];
    if (ev?.type === "text" && typeof part?.text === "string") return [part.text];
    return [];
  },

  canProvide(_access: Access, _grants: Grants): boolean {
    return true; // no sandbox to refuse a grant; the network grant is a no-op
  },

  grantWarning(_grants: Grants): string | null {
    return null; // no sandbox to step outside
  },

  weakerConfinement(access: Access): string | null {
    return access === "write"
      ? "opencode has no OS sandbox: tool rules only"
      : `opencode has no OS sandbox: access "${access}" is enforced by tool rules only, and ${access} can still write through the shell`;
  },

  exportTokens(sessionId: string): Command {
    return { argv: ["opencode", "session", "export", "--standalone", sessionId], env: {} };
  },

  parseExport(json: string | unknown): Tokens {
    let data: unknown = json;
    if (typeof json === "string") {
      try {
        data = JSON.parse(json);
      } catch {
        data = undefined;
      }
    }
    return tokensFrom(obj(obj(data)?.info)?.tokens as Json | undefined);
  },
};
