import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { ROLE_PREAMBLE, taskPreamble } from "../../src/inbox/framing.ts";
import { runtimeFor } from "../../src/runtimes/index.ts";
import { shellQuoteArgv, type CommandSpec } from "../../src/runtimes/runtime.ts";

const grok = () => runtimeFor("grok");
const fixture = (name: string) => readFileSync(new URL(`../fixtures/runtimes/grok/${name}.jsonl`, import.meta.url), "utf8");
const base: CommandSpec = { prompt: "You write code.", brief: "Fix the bug.", model: "grok-4.7", access: "write",
  grants: { network: false, writable: [], hooks: false, issues: false }, docsPaths: ["docs"], checkout: "/w/repo",
  agentFile: "/runs/run.1.agent.md", toolGuard: ["/bin/node", "/maestro/bin.js", "_tool-guard"] } as CommandSpec;
const argv = (spec: Partial<CommandSpec> = {}) => grok().command({ ...base, ...spec }).argv;
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
const agent = (spec: Partial<CommandSpec> = {}) => {
  const file = grok().command({ ...base, ...spec }).files?.[0];
  assert.ok(file);
  const match = file.content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert.ok(match, file.content);
  return { file, front: parseYaml(match[1]!) as Record<string, any>, body: match[2]! };
};
const rules = (args: string[], flagName: string) => args.flatMap((x, i) => args[i - 1] === flagName ? [x] : []);
const deniedTools = (args: string[]) => rules(args, "--disallowed-tools").flatMap((value) => value.split(","));

test("fresh write run: argv, compat-isolation env", () => {
  const c = grok().command(base);
  assert.deepEqual(c.argv.slice(0, 10), ["grok", "-p", base.brief, "--output-format", "streaming-messages-json", "-m", base.model, "--permission-mode", "dontAsk", "--agent"]);
  assert.equal(flag(c.argv, "--agent"), base.agentFile);
  assert.equal(flag(c.argv, "--sandbox"), "workspace");
  assert.equal(c.stdin, undefined);
  for (const key of ["GROK_CLAUDE_HOOKS_ENABLED", "GROK_CLAUDE_MCPS_ENABLED", "GROK_CLAUDE_AGENTS_ENABLED",
    "GROK_CLAUDE_SKILLS_ENABLED", "GROK_CLAUDE_RULES_ENABLED", "GROK_CURSOR_HOOKS_ENABLED", "GROK_CURSOR_MCPS_ENABLED"]) {
    assert.equal(c.env[key], "0", key);
    for (const access of ["read", "write", "docs"] as const) assert.equal(grok().command({ ...base, access }).env[key], "0", `${access}: ${key}`);
  }
});

test("briefFile uses --prompt-file instead of -p", () => {
  const c = grok().command({ ...base, briefFile: "/runs/brief.md", brief: "x".repeat(102_401) });
  assert.equal(flag(c.argv, "--prompt-file"), "/runs/brief.md");
  assert.equal(c.argv.includes("-p"), false);
  assert.equal(c.stdin, undefined);
});

test("allow rules mirror claude's allowed MCP tools", () => {
  const inbox = { node: "/bin/node", main: "/w/main.js" };
  const plain = rules(argv(), "--allow");
  assert.deepEqual(plain.filter((x) => x.startsWith("MCPTool(")), []);
  const core = rules(argv({ inbox }), "--allow").filter((x) => x.startsWith("MCPTool("));
  assert.deepEqual(core.sort(), ["ask", "inbox", "send"].map((x) => `MCPTool(maestro__${x})`).sort());
  const expanded = rules(argv({ inbox, grants: { ...base.grants, issues: true }, task: { tree: "tt", id: "t" } }), "--allow");
  for (const name of ["search", "get", "create", "update", "link", "unlink", "comment", "relations"]) assert.ok(expanded.includes(`MCPTool(maestro__issue_${name})`));
  for (const name of ["tasks", "claim", "update_task", "add_task"]) assert.ok(expanded.includes(`MCPTool(maestro__${name})`));
  assert.ok(!core.some((x) => /issue_|tasks|claim|update_task|add_task/.test(x)));
});

test("#329 a qa run allows qa_result under dontAsk", () => {
  const inbox = { node: "/bin/node", main: "/w/main.js" };
  assert.equal(rules(argv({ inbox }), "--allow").includes("MCPTool(maestro__qa_result)"), false);
  assert.ok(rules(argv({ inbox, qaResult: true }), "--allow").includes("MCPTool(maestro__qa_result)"));
});

test("resumed tree session carries the task preamble like codex", () => {
  const spec = { resumeSession: "session-1", task: { tree: "tt", id: "t" } };
  assert.equal(flag(argv(spec), "-r"), "session-1");
  assert.match(agent(spec).body, new RegExp(taskPreamble("t").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(flag(argv(spec), "-p") ?? "", /task/i);
});

test("never emits always-approve, bypassPermissions, sandbox off or devbox", () => {
  for (const access of ["read", "write", "docs"] as const) for (const grants of [base.grants, { ...base.grants, network: true, issues: true }]) {
    const a = argv({ access, grants, resumeSession: "session-1" }).join(" ");
    assert.doesNotMatch(a, /--always-approve|bypassPermissions|--sandbox (?:off|devbox)/);
  }
});

test("agent file body carries the role prompt and preambles", () => {
  const { body, file } = agent({ prompt: "Heading: ---\nkey: [value]", inbox: { node: "/bin/node", main: "/w/main.js" }, task: { tree: "tt", id: "t" } });
  assert.equal(file.path, base.agentFile);
  assert.match(body, /Heading: ---\nkey: \[value\]/);
  assert.ok(body.includes(ROLE_PREAMBLE));
  assert.ok(body.includes(taskPreamble("t")));
});

test("agent file mcpServers carries the worker server with no env key", () => {
  const withInbox = agent({ inbox: { node: "/bin/node", main: "/w/main.js" } }).front;
  assert.deepEqual(withInbox.mcpServers, [{ name: "maestro", command: "/bin/node", args: ["/w/main.js", "mcp", "--worker"] }]);
  assert.equal(Object.hasOwn(withInbox, "env"), false);
  assert.equal(agent().front.mcpServers, undefined);
});

test("agent file hooks carry inboxNudge and agentEvent as shell-quoted argv", () => {
  const nudge = ["/bin/echo", "a b'c"];
  const event = ["/bin/echo", "d e'f"];
  const hooks = agent({ inboxNudge: nudge, agentEvent: event }).front.hooks;
  for (const name of ["PostToolUse", "Stop"]) assert.equal(hooks[name][0].hooks[0].command, shellQuoteArgv([...nudge, "--event", name]));
  assert.equal(hooks.SubagentStart[0].hooks[0].command, shellQuoteArgv([...event, "SubagentStart", "--detail-from-stdin"]));
  assert.equal(agent().front.hooks, undefined);
});

test("parse reads init/assistant/result into model, sessionId, tokens", () => {
  const p = grok().parse(fixture("success"));
  assert.equal(p.model, "grok-4.7"); assert.equal(p.sessionId, "sample-session");
  assert.equal(p.isError, false); assert.equal(p.result, "Done.");
  assert.deepEqual(p.tokens, { input: 12, output: 8, cache_read: 20, cache_write: 4 });
});
test("parse tolerates a truncated or corrupt last line", () => {
  const p = grok().parse(`${fixture("success")}\n{broken`);
  assert.equal(p.isError, false); assert.equal(p.result, "Done.");
  assert.equal(grok().parse('{"type":"system","subtype":"init","session_id":"s"}\n{broken').isError, true);
});
test("parse sets errorKind for unknown model, rate limit and context exceeded", () => {
  const unknown = grok().parse(fixture("unknown-model"));
  assert.equal(unknown.errorKind, "model_unavailable");
  assert.match(unknown.result, /unknown model id/);
  for (const [message, kind] of [["RATE_LIMITED", "rate_limited"], ["context window exceeded", "context_exceeded"]]) {
    const p = grok().parse(JSON.stringify({ type: "result", is_error: true, errors: [message], result: "" }));
    assert.equal(p.errorKind, kind);
    assert.equal(p.result, message);
  }
});
test("a 402 usage balance exhausted error is a capacity failure, so it falls back", () => {
  // The exact text grok 1.0.70 printed for issue #119.
  const result = 'Internal error: {\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\n  "http_status": 402\n}';
  assert.equal(grok().parse(JSON.stringify({ type: "result", is_error: true, result })).errorKind, "rate_limited");
  for (const other of ["HTTP 402", "status code: 402"]) assert.equal(grok().parse(JSON.stringify({ type: "result", is_error: true, result: other })).errorKind, "rate_limited", other);
});
test("#420 grok 2.x refusing --agent is a startup failure that falls back, and says to pin 1.x", () => {
  // Captured from the real grok 2.0.9 binary run with the 1.x argv.
  const p = grok().parse(fixture("v2-agent-unsupported"));
  assert.equal(p.isError, true);
  assert.equal(p.errorKind, "model_unavailable");
  assert.match(p.result, /does not support --agent yet/);
  assert.match(p.result, /grok 2\.x.*pin grok 1\.x/i);
});
test("#420 any zero-turn startup failure falls back to another tier", () => {
  // Captured from the real grok 2.0.9 binary with no login in its GROK_HOME.
  const p = grok().parse(fixture("not-signed-in"));
  assert.equal(p.errorKind, "model_unavailable");
  assert.match(p.result, /Not signed in/);
  assert.doesNotMatch(p.result, /pin grok 1\.x/);
});
test("#420 a failure after the model ran, or with no turn count, stays an ordinary error", () => {
  for (const extra of [{ num_turns: 3 }, {}, { num_turns: 0, duration_api_ms: 4200 }, { num_turns: 0, usage: { input_tokens: 900, output_tokens: 0 } }]) {
    const p = grok().parse(JSON.stringify({ type: "result", is_error: true, errors: ["tool crashed"], ...extra }));
    assert.equal(p.errorKind, undefined, JSON.stringify(extra));
  }
  // An earlier, specific kind still wins over the zero-turn fallback.
  assert.equal(grok().parse(JSON.stringify({ type: "result", is_error: true, num_turns: 0, errors: ["RATE_LIMITED"] })).errorKind, "rate_limited");
});
test("no result line leaves isError true", () => assert.equal(grok().parse('{"type":"system","subtype":"init"}').isError, true));
test("view renders assistant text and tool_use lines like claude", () => {
  const event = JSON.parse(fixture("tool_calls").trim().split("\n")[0]!);
  const lines = grok().view(event);
  assert.equal(lines[0], "Checking files.");
  assert.match(lines[1] ?? "", /read_file/);
});
test("read access uses --sandbox read-only and disallows write tools", () => {
  const a = argv({ access: "read" });
  assert.equal(flag(a, "--sandbox"), "read-only");
  const denied = deniedTools(a);
  for (const tool of ["write", "search_replace", "run_terminal_command"]) assert.ok(denied.includes(tool), tool);
});
test("write access uses --sandbox workspace", () => {
  const a = argv(); assert.equal(flag(a, "--sandbox"), "workspace");
  assert.ok(!deniedTools(a).some((x) => /write|search_replace/.test(x)));
});
test("disallowed tools use one comma-separated flag in every access mode", () => {
  for (const access of ["read", "write", "docs"] as const) {
    const a = argv({ access });
    const values = rules(a, "--disallowed-tools");
    assert.ok(values.length <= 1, `${access}: ${values.length} flags`);
    if (access !== "write") assert.ok(values[0]!.includes(","), `${access}: expected a comma-separated list`);
  }
});
test("docs access uses a PreToolUse guard for resolved roots and keeps the shell (#143)", () => {
  const docsPaths = ["docs/a: b/**", "docs/#x"];
  const toolGuard = ["/bin/node", "/maestro/a b'c/bin.js", "_tool-guard"];
  const a = argv({ access: "docs", docsPaths, toolGuard } as Partial<CommandSpec>);
  assert.equal(flag(a, "--sandbox"), "workspace");
  assert.ok(!deniedTools(a).includes("run_terminal_command"), "docs roles (qa) must run tests");
  for (const tool of ["spawn_subagent", "image_gen", "image_edit", "workflow"]) assert.ok(deniedTools(a).includes(tool), tool);
  const hooks = agent({ access: "docs", docsPaths, toolGuard } as Partial<CommandSpec>).front.hooks;
  assert.equal(hooks.PreToolUse[0].hooks[0].type, "command");
  assert.equal(hooks.PreToolUse[0].hooks[0].command,
    shellQuoteArgv([...toolGuard, "--write", "/w/repo/docs/a: b", "--write", "/w/repo/docs/#x"]));
  assert.ok(!a.some((x) => x.startsWith("Edit(")), "headless Edit rules do not confine writes");
});
test("docs command passes globs to the guard and refuses unsafe paths", () => {
  assert.throws(() => argv({ access: "docs", toolGuard: undefined } as Partial<CommandSpec>), /guard|docs/i);
  const docsPaths = ["docs/**", "**/*.md", "docs/**/nested", "docs/file?.md", "docs/[ab]"];
  const hooks = agent({ access: "docs", docsPaths }).front.hooks;
  assert.equal(hooks.PreToolUse[0].hooks[0].command, shellQuoteArgv([
    ...base.toolGuard!, "--write", "/w/repo/docs", "--write-glob", "/w/repo/**/*.md",
    "--write-glob", "/w/repo/docs/**/nested", "--write-glob", "/w/repo/docs/file?.md",
    "--write-glob", "/w/repo/docs/[ab]",
  ]));
  for (const path of ["", "docs/../other", "docs/**/../other"]) assert.throws(() => argv({ access: "docs", docsPaths: [path] }), /path|docs/i, path);
});
test("canProvide refuses writable grants but allows host_commands", () => {
  assert.equal(grok().canProvide("write", base.grants), true);
  assert.equal(grok().canProvide("write", { ...base.grants, writable: ["out"] }), false);
  assert.equal(grok().canProvide("write", { ...base.grants, host_commands: ["mix test *"] }), true);
});
test("host_commands write grants are providable by codex, grok and claude", () => {
  const grants = { network: true, writable: [], hooks: false, host_commands: ["mix test *"] };
  for (const runtime of ["codex", "grok", "claude"] as const) {
    assert.equal(runtimeFor(runtime).canProvide("write", grants), true, runtime);
  }
});
test("grantWarning explains grok ignores host_commands while localhost is reachable", () => {
  assert.match(grok().grantWarning({ ...base.grants, host_commands: ["mix test *"] })!, /ignores.*host_commands/i);
  assert.match(grok().grantWarning({ ...base.grants, host_commands: ["mix test *"] })!, /localhost/i);
  const combined = grok().grantWarning({ ...base.grants, network: true, host_commands: ["mix test *"] })!;
  assert.match(combined, /cannot restrict network/i);
  assert.match(combined, /ignores.*host_commands/i);
});
test("weakerConfinement warns for docs; grantWarning covers network and temp-dir", () => {
  const docsWarning = grok().weakerConfinement("docs", ["docs"]);
  assert.match(docsWarning!, /tool.level|PreToolUse/i);
  assert.match(docsWarning!, /kernel/i);
  assert.match(docsWarning!, /temp|\/tmp/i);
  assert.match(docsWarning!, /network: false.*not enforced/i);
  assert.match(docsWarning!, /docs can still write through the shell/i);
  assert.match(grok().weakerConfinement("write")!, /temp|\/tmp/i);
  assert.match(grok().weakerConfinement("write")!, /network: false.*not enforced/i);
  assert.equal(grok().weakerConfinement("read"), null);
  assert.match(grok().grantWarning({ ...base.grants, network: true })!, /network/i);
  assert.equal(grok().grantWarning(base.grants), null);
});

test("F10 S12 Grok settings do not register the Claude-only lease hook", () => {
  assert.ok(!argv().join(" ").includes("_lease-hook"));
  assert.ok(grok().weakerConfinement("docs", ["docs"])?.includes("PreToolUse"));
});

test("#299: a daemon URL makes mcpServers an HTTP entry with the run token env var, with no stdio server", () => {
  const front = agent({ inbox: { node: "/bin/node", main: "/w/main.js", url: "http://127.0.0.1:47990/mcp" } }).front;
  assert.deepEqual(front.mcpServers, [{ name: "maestro", url: "http://127.0.0.1:47990/mcp",
    bearer_token_env_var: "MAESTRO_RUN_TOKEN", headers: { "X-Maestro-Checkout": "/w/repo" } }]);
  assert.ok(!JSON.stringify(front).includes("--worker"));
  assert.ok(argv({ inbox: { node: "/bin/node", main: "/w/main.js", url: "http://127.0.0.1:47990/mcp" } }).includes("MCPTool(maestro__ask)"));
});
