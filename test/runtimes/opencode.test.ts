import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ROLE_PREAMBLE, taskPreamble } from "../../src/inbox/framing.ts";

test("bound task appends its preamble; unbound prompt stays unchanged", () => {
  const inbox = { node: "/usr/bin/node", main: "/w/main.js" };
  const plain = opencode.command({ ...base, inbox });
  const bound = opencode.command({ ...base, inbox, task: { tree: "tt_12345678", id: "t_12345678" } });
  const hint = 'In OpenCode, call these tools through the execute tool, e.g. `await tools.maestro.ask({ body: "..." })`.';
  assert.equal(plain.argv.at(-1), `You are a writer.\n\n${ROLE_PREAMBLE}\n\n${hint}\n\nFix the bug.`);
  assert.equal(bound.argv.at(-1), `You are a writer.\n\n${ROLE_PREAMBLE}\n\n${hint}\n\n${taskPreamble("t_12345678")}\n\nFix the bug.`);
  assert.deepEqual(bound.argv.slice(0, -1), plain.argv.slice(0, -1));
});

test("resumed tree session carries the task preamble", () => {
  const c = opencode.command({ ...base, inbox: { node: "/usr/bin/node", main: "/w/main.js" },
    task: { tree: "tt_12345678", id: "t_12345678" }, resumeSession: "sid-1" });
  assert.equal(c.argv.at(-1), `${taskPreamble("t_12345678")}\n\nFix the bug.`);
});
import { runtimeFor, opencode } from "../../src/runtimes/index.ts";
import type { CommandSpec } from "../../src/runtimes/runtime.ts";

const read = (p: string) => readFileSync(new URL(`../fixtures/runtimes/${p}`, import.meta.url), "utf8");
const fixture = (n: string) => read(`opencode/${n}.jsonl`);
const base: CommandSpec = {
  prompt: "You are a writer.", brief: "Fix the bug.", model: "opencode/big-pickle", access: "write",
  grants: { network: false, writable: [], hooks: false }, docsPaths: ["docs/**"], checkout: "/w/repo",
};
const cfg = (c: { env: Record<string, string> }) => JSON.parse(c.env.OPENCODE_CONFIG_CONTENT!);

test("registered in runtimeFor", () => {
  assert.equal(runtimeFor("opencode"), opencode);
});

test("fresh argv has --standalone, role+brief as the message", () => {
  const c = opencode.command(base);
  assert.deepEqual(c.argv, [
    "opencode", "run", "--standalone", "--format", "json", "-m", "opencode/big-pickle", "--auto", "--",
    "You are a writer.\n\nFix the bug.",
  ]);
  assert.equal(c.stdin, undefined);
});

test("resume adds -s <sid>", () => {
  const { argv } = opencode.command({ ...base, resumeSession: "ses_1" });
  assert.deepEqual(argv.slice(8, 11), ["-s", "ses_1", "--"]);
  assert.equal(argv.at(-1), "Fix the bug.");
});

test("brief file uses -f", () => {
  const { argv } = opencode.command({ ...base, briefFile: "/r/b.md" });
  assert.deepEqual(argv.slice(8, 11), ["-f", "/r/b.md", "--"]);
  assert.ok(!argv.join("\n").includes("Fix the bug."));
});

test("read: edit denied", () => {
  assert.deepEqual(cfg(opencode.command({ ...base, access: "read" })), { permission: { edit: "deny" } });
});

test("docs: edit denied except docs paths; shell left allowed so docs roles can run commands (#136)", () => {
  const c = cfg(opencode.command({ ...base, access: "docs", docsPaths: ["docs/**", "notes/**"] }));
  assert.deepEqual(c.permission, { edit: { "*": "deny", "docs/**": "allow", "notes/**": "allow" } });
});

test("write: empty config", () => {
  assert.deepEqual(cfg(opencode.command(base)), {});
});

test("agent event adds the built plugin directory and argv prefix", () => {
  const command = opencode.command({ ...base, agentEvent: ["/usr/bin/node", "/w/main.js", "_agent-event", "r/1"] }, () => true);
  const config = cfg(command);
  assert.deepEqual(config.plugin, [dirname(fileURLToPath(new URL("../../dist/runtimes/opencode-plugin/index.js", import.meta.url)))]);
  assert.equal(command.env.MAESTRO_AGENT_EVENT, JSON.stringify(["/usr/bin/node", "/w/main.js", "_agent-event", "r/1"]));
});

test("agent event omits plugin registration when its built directory is missing", () => {
  const command = opencode.command({ ...base, agentEvent: ["/usr/bin/node", "/w/main.js"] }, () => false);
  assert.equal(cfg(command).plugin, undefined);
  assert.equal(command.env.MAESTRO_AGENT_EVENT, '["/usr/bin/node","/w/main.js"]');
});

/** Exact expected argv/env for an access level, built the same way opencode.ts's command() does. */
function expectedArgv(resumeSession: string | undefined): string[] {
  const head = ["opencode", "run", "--standalone", "--format", "json", "-m", "opencode/big-pickle", "--auto"];
  const resume = resumeSession ? ["-s", resumeSession] : [];
  const message = resumeSession ? "Fix the bug." : "You are a writer.\n\nFix the bug.";
  return [...head, ...resume, "--", message];
}
function expectedEnv(access: "read" | "docs" | "write"): string {
  if (access === "read") return JSON.stringify({ permission: { edit: "deny" } });
  if (access === "docs") return JSON.stringify({ permission: { edit: { "*": "deny", "docs/**": "allow" } } });
  return "{}";
}

test("S54: fresh x resume x every access level matches the spec's mapping (complete argv)", () => {
  for (const access of ["read", "docs", "write"] as const) {
    for (const resumeSession of [undefined, "ses_9"] as const) {
      const c = opencode.command({ ...base, access, ...(resumeSession ? { resumeSession } : {}) });
      assert.deepEqual(c.argv, expectedArgv(resumeSession));
      assert.deepEqual(c.env, { OPENCODE_CONFIG_CONTENT: expectedEnv(access) });
    }
  }
});

test("Fix round 1 Minor: inbox-enabled command is the complete argv and env, not selected flags", () => {
  const c = opencode.command({ ...base, inbox: { node: "/usr/bin/node", main: "/w/main.js" } });
  const executeHint = 'In OpenCode, call these tools through the execute tool, e.g. `await tools.maestro.ask({ body: "..." })`.';
  const message = `You are a writer.\n\n${ROLE_PREAMBLE}\n\n${executeHint}\n\nFix the bug.`;
  assert.deepEqual(c.argv, [
    "opencode", "run", "--standalone", "--format", "json", "-m", "opencode/big-pickle", "--auto", "--", message,
  ]);
  assert.deepEqual(c.env, {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      mcp: {
        servers: {
          maestro: {
            type: "local", codemode: true,
            command: ["/usr/bin/node", "/w/main.js", "mcp", "--worker"],
            environment: { MAESTRO_RUN_TOKEN: "{env:MAESTRO_RUN_TOKEN}" },
          },
        },
      },
    }),
  });
  assert.equal(c.stdin, undefined);
});

test("Task 6: without inbox, no mcp key is added and the prompt is unchanged", () => {
  const config = cfg(opencode.command(base));
  assert.equal(config.mcp, undefined);
  assert.equal(opencode.command(base).argv.at(-1), "You are a writer.\n\nFix the bug.");
});

test("grantWarning is null: there is no sandbox to step outside", () => {
  assert.equal(opencode.grantWarning({ network: true, writable: [], hooks: false, host_commands: ["mix test *"] }), null);
});

test("weakerConfinement is non-null for every access level", () => {
  for (const a of ["read", "docs", "write"] as const) assert.ok(opencode.weakerConfinement(a));
});

test("weakerConfinement warns that read and docs can still write through the shell", () => {
  for (const a of ["read", "docs"] as const) assert.match(opencode.weakerConfinement(a)!, /can still write through the shell/);
});

test("parse success (v1): tokens, session, no export needed", () => {
  const p = opencode.parse(fixture("success"));
  assert.equal(p.sessionId, "ses_f21084d44ffebzykvYTHjAMudm");
  assert.equal(p.isError, false);
  assert.equal(p.result, "ok");
  assert.deepEqual(p.tokens, { input: 12556, output: 42, cache_read: 0, cache_write: 0 });
  assert.equal(p.needsExport, undefined);
});

test("parse resume keeps the session id", () => {
  assert.equal(opencode.parse(fixture("resume")).sessionId, "ses_f21084d44ffebzykvYTHjAMudm");
});

test("S59: tokens are summed across multi_step", () => {
  const p = opencode.parse(fixture("multi_step"));
  assert.equal(p.result, "done");
  assert.deepEqual(p.tokens, { input: 12716, output: 84, cache_read: 25200, cache_write: 100 });
});

test("S61: model unavailable is detected before or after step_start", () => {
  const p = opencode.parse(fixture("model_unavailable"));
  assert.equal(p.isError, true);
  assert.equal(p.errorKind, "model_unavailable");
  const later = opencode.parse(
    '{"type":"step_start","timestamp":1793029450600,"sessionID":"ses_x","part":{"type":"step-start"}}\n{"type":"error","timestamp":1793029450673,"sessionID":"ses_x","error":{"type":"provider.invalid-request","message":"Upstream request failed: Model is unavailable.","status":400,"response":{"body":"{\\"error\\":{\\"type\\":\\"server_error\\",\\"message\\":\\"Upstream request failed: Model is unavailable.\\"}}"}}}');
  assert.equal(later.isError, true);
  assert.equal(later.errorKind, "model_unavailable");
  assert.equal(later.result, "Upstream request failed: Model is unavailable.");
  const other = opencode.parse(
    '{"type":"step_start","sessionID":"s"}\n{"type":"error","sessionID":"s","error":{"name":"UnknownError","data":{"message":"Unexpected server error."}}}\n');
  assert.equal(other.isError, true);
  assert.equal(other.errorKind, undefined);
});

test("rate limits are detected even after step_start", () => {
  const p = opencode.parse('{"type":"step_start","timestamp":1792612223261,"sessionID":"ses_x","part":{"type":"step-start"}}\n{"type":"error","timestamp":1792612223313,"sessionID":"ses_x","error":{"type":"provider.quota","message":"Rate limit exceeded. Please try again later.","status":429,"response":{"body":"{\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"FreeUsageLimitError\\",\\"message\\":\\"Rate limit exceeded. Please try again later.\\"}}"}}}');
  assert.equal(p.isError, true);
  assert.equal(p.errorKind, "rate_limited");
});

test("provider errors after a step are retryable without changing earlier-error priority", () => {
  const step = JSON.stringify({ type: "step_start", sessionID: "s" });
  const error = (value: Record<string, unknown>) => JSON.stringify({ type: "error", sessionID: "s", error: value });
  const provider = { type: "provider.unknown", message: "Provider reported an error (finish_reason: error)", status: 200 };
  assert.equal(opencode.parse(`${step}\n${error(provider)}`).errorKind, "provider_error");
  assert.equal(opencode.parse(error(provider)).errorKind, "model_unavailable");
  assert.equal(opencode.parse(`${step}\n${error({ ...provider, status: 429 })}`).errorKind, "rate_limited");
  assert.equal(opencode.parse(`${step}\n${error({ message: "Payment Required", status: 402 })}`).errorKind, "rate_limited");
  assert.equal(opencode.parse(`${step}\n${error({ message: "finish_reason:error" })}`).errorKind, "provider_error");
  assert.equal(opencode.parse(`${step}\n${error({ message: "Unexpected server error" })}`).errorKind, undefined);
});

test("mid-task rate limit keeps completed-step tokens", () => {
  const jsonl = [
    { type: "step_start", sessionID: "ses_x", part: { type: "step-start" } },
    { type: "tool_use", sessionID: "ses_x", part: { type: "tool", tool: "read", state: { input: { path: "src/main.ts" } } } },
    { type: "step_finish", sessionID: "ses_x", part: { type: "step-finish", tokens: { input: 120, output: 25, cache: { read: 30, write: 5 } } } },
    { type: "step_start", sessionID: "ses_x", part: { type: "step-start" } },
    { type: "error", sessionID: "ses_x", error: { type: "provider.quota", message: "Rate limit exceeded. Please try again later.", status: 429, response: { body: '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Rate limit exceeded. Please try again later."}}' } } },
  ].map((event) => JSON.stringify(event)).join("\n");
  const p = opencode.parse(jsonl);
  assert.equal(p.isError, true);
  assert.equal(p.errorKind, "rate_limited");
  assert.deepEqual(p.tokens, { input: 120, output: 25, cache_read: 30, cache_write: 5 });
});

test("context overflow is context_exceeded, never model_unavailable", () => {
  const p = opencode.parse('{"type":"error","sessionID":"s","error":{"data":{"message":"Context size has been exceeded."}}}\n');
  assert.equal(p.errorKind, "context_exceeded");
});

test("v2 success with no step_finish: zero tokens and needsExport", () => {
  const p = opencode.parse(read("opencode-v2/success.jsonl"));
  assert.equal(p.isError, false);
  assert.equal(p.result, "ok");
  assert.deepEqual(p.tokens, { input: 0, output: 0, cache_read: 0, cache_write: 0 });
  assert.equal(p.needsExport, true);
});

test("truncated last line is tolerated", () => {
  const text = fixture("success").trimEnd();
  const p = opencode.parse(text.slice(0, text.length - 10));
  assert.equal(p.sessionId, "ses_f21084d44ffebzykvYTHjAMudm");
  assert.equal(p.needsExport, true);
});

test("no events at all is an error", () => {
  assert.equal(opencode.parse("").isError, true);
});

test("exportTokens command and parseExport", () => {
  assert.deepEqual(opencode.exportTokens("ses_x"), { argv: ["opencode", "session", "export", "--standalone", "ses_x"], env: {} });
  const t = opencode.parseExport(read("opencode-v2/session-export.json"));
  assert.deepEqual(t, { input: 5187, output: 31, cache_read: 4032, cache_write: 0 });
  assert.deepEqual(opencode.parseExport("not json"), { input: 0, output: 0, cache_read: 0, cache_write: 0 });
});

test("view: tool_use and text", () => {
  const lines = read("opencode-v2/tool_calls.jsonl").trim().split("\n").flatMap((l) => opencode.view(JSON.parse(l)));
  assert.ok(lines.some((l) => l.startsWith("→ ")));
  assert.deepEqual(opencode.view({ type: "text", part: { text: "hi" } }), ["hi"]);
  assert.deepEqual(opencode.view({ type: "step_start" }), []);
});

test("a brief of --help is never a flag: message follows `--` (fresh, resume, file)", () => {
  const hostile = { ...base, prompt: "", brief: "--help" };
  assert.deepEqual(opencode.command(hostile).argv.slice(-2), ["--", "\n\n--help"]);
  const resume = opencode.command({ ...hostile, resumeSession: "ses_1" }).argv;
  assert.deepEqual(resume.slice(-4), ["-s", "ses_1", "--", "--help"]);
  const file = opencode.command({ ...hostile, briefFile: "/r/b.md" }).argv;
  assert.deepEqual(file.slice(-4, -1), ["-f", "/r/b.md", "--"]);
});

test("inboxNudge adds MAESTRO_INBOX_NUDGE env and loads plugin when set", () => {
  const inboxNudge = ["/usr/bin/node", "/w/main.js", "_inbox-pending", "--run", "r1"];
  const c = opencode.command({ ...base, inboxNudge }, () => true);
  assert.equal(c.env.MAESTRO_INBOX_NUDGE, JSON.stringify(inboxNudge));
  const config = cfg(c);
  assert.deepEqual(config.plugin, [dirname(fileURLToPath(new URL("../../dist/runtimes/opencode-plugin/index.js", import.meta.url)))]);
});

test("inboxNudge loads plugin even without agentEvent", () => {
  const inboxNudge = ["/usr/bin/node", "/w/main.js", "_inbox-pending", "--run", "r1"];
  const c = opencode.command({ ...base, inboxNudge }, () => true);
  const config = cfg(c);
  assert.deepEqual(config.plugin, [dirname(fileURLToPath(new URL("../../dist/runtimes/opencode-plugin/index.js", import.meta.url)))]);
});

test("no inboxNudge means no MAESTRO_INBOX_NUDGE env", () => {
  const c = opencode.command(base);
  assert.equal(c.env.MAESTRO_INBOX_NUDGE, undefined);
});

test("F10 S12 OpenCode settings do not register the Claude-only lease hook", () => {
  assert.ok(!opencode.command(base).argv.join(" ").includes("_lease-hook"));
});

test("#299: a daemon URL makes the maestro server remote with the run token header, with no stdio server", () => {
  const c = opencode.command({ ...base, inbox: { node: "/usr/bin/node", main: "/w/main.js", url: "http://127.0.0.1:47990/mcp" } });
  assert.deepEqual(JSON.parse(c.env.OPENCODE_CONFIG_CONTENT!), {
    mcp: {
      servers: {
        maestro: {
          type: "remote", codemode: true, url: "http://127.0.0.1:47990/mcp",
          headers: { Authorization: "Bearer {env:MAESTRO_RUN_TOKEN}", "X-Maestro-Checkout": "/w/repo" },
        },
      },
    },
  });
  assert.ok(!c.env.OPENCODE_CONFIG_CONTENT!.includes("--worker"));
});

test("#299: a checkout containing an OpenCode substitution pattern keeps the stdio server", () => {
  for (const checkout of ["/w/{env:HOME}", "/w/{file:/etc/passwd}"]) {
    const c = opencode.command({ ...base, checkout, inbox: { node: "/usr/bin/node", main: "/w/main.js", url: "http://127.0.0.1:47990/mcp" } });
    const server = JSON.parse(c.env.OPENCODE_CONFIG_CONTENT!).mcp.servers.maestro;
    assert.equal(server.type, "local");
    assert.ok(!c.env.OPENCODE_CONFIG_CONTENT!.includes(checkout));
  }
});
