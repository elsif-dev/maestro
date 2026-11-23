import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROLE_PREAMBLE, taskPreamble } from "../../src/inbox/framing.ts";
import { runtimeFor } from "../../src/runtimes/index.ts";
import { shellQuoteArgv } from "../../src/runtimes/runtime.ts";
import type { CommandSpec } from "../../src/runtimes/runtime.ts";

test("bound task appends its preamble; unbound prompt stays unchanged", () => {
  const inbox = { node: "/usr/bin/node", main: "/w/main.js" };
  const plain = codex.command({ ...base, inbox });
  const bound = codex.command({ ...base, inbox, task: { tree: "tt_12345678", id: "t_12345678" } });
  assert.equal(plain.stdin, `You are a writer.\n\n${ROLE_PREAMBLE}\n\nFix the bug.`);
  assert.equal(bound.stdin, `You are a writer.\n\n${ROLE_PREAMBLE}\n\n${taskPreamble("t_12345678")}\n\nFix the bug.`);
  assert.deepEqual(bound.argv, plain.argv);
});

test("resumed tree session carries the task preamble", () => {
  const c = codex.command({ ...base, inbox: { node: "/usr/bin/node", main: "/w/main.js" },
    task: { tree: "tt_12345678", id: "t_12345678" }, resumeSession: "sid-1" });
  assert.equal(c.stdin, `${taskPreamble("t_12345678")}\n\nFix the bug.`);
});

const fixture = (n: string) => readFileSync(new URL(`../fixtures/runtimes/codex/${n}.jsonl`, import.meta.url), "utf8");
const codex = runtimeFor("codex");
const base: CommandSpec = {
  prompt: "You are a writer.", brief: "Fix the bug.", model: "gpt-6", access: "write",
  grants: { network: false, writable: [], hooks: false }, docsPaths: ["docs"], checkout: "/w/repo",
};

test("fresh write run: -s, brief on stdin, hooks enabled, no grants", () => {
  const c = codex.command(base);
  assert.deepEqual(c.argv, [
    "codex", "exec", "--json", "-m", "gpt-6", "-s", "workspace-write",
    "-c", 'approval_policy="never"', "--skip-git-repo-check", "--ignore-user-config", "--enable", "hooks", "--dangerously-bypass-hook-trust", "-",
  ]);
  assert.equal(c.stdin, "You are a writer.\n\nFix the bug.");
  assert.deepEqual(c.env, {});
});

// Plain `-s read-only` leaves /tmp read-only too, so test suites fail on mkdtemp (#112).
test("read: read-only profile with writable temp dirs, no -s", () => {
  const { argv } = codex.command({ ...base, access: "read" });
  assert.deepEqual(argv.slice(5, 11), [
    "-c", 'default_permissions="readtmp"',
    "-c", 'permissions.readtmp.extends=":read-only"',
    "-c", 'permissions.readtmp.filesystem={":slash_tmp"="write",":tmpdir"="write"}',
  ]);
  assert.ok(!argv.includes("-s"));
  assert.ok(!argv.some((a) => a.startsWith("sandbox_mode") || a.startsWith("sandbox_workspace_write")));
});

test("resume: exec resume <sid>, sandbox_mode via -c, no -s, brief only", () => {
  const c = codex.command({ ...base, resumeSession: "sid-1" });
  assert.deepEqual(c.argv, [
    "codex", "exec", "resume", "sid-1", "--json", "-m", "gpt-6", "-c", 'sandbox_mode="workspace-write"',
    "-c", 'approval_policy="never"', "--skip-git-repo-check", "--ignore-user-config", "--enable", "hooks", "--dangerously-bypass-hook-trust", "-",
  ]);
  assert.ok(!c.argv.includes("-s"));
  assert.equal(c.stdin, "Fix the bug.");
});

test("grants render as -c overrides, with escaping", () => {
  const { argv } = codex.command({ ...base, grants: { network: true, writable: ['/w/a"b\\c/.agents'], hooks: false } });
  assert.ok(argv.includes("sandbox_workspace_write.network_access=true"));
  assert.ok(argv.includes('sandbox_workspace_write.writable_roots=["/w/a\\"b\\\\c/.agents"]'));
});

test("grants are kept on resume", () => {
  const { argv } = codex.command({ ...base, resumeSession: "s", grants: { network: true, writable: ["/w/.agents"], hooks: false } });
  assert.ok(argv.includes("sandbox_workspace_write.network_access=true"));
  assert.ok(argv.includes('sandbox_workspace_write.writable_roots=["/w/.agents"]'));
});

test("empty grants add nothing", () => {
  const { argv } = codex.command(base);
  assert.ok(!argv.some((a) => a.startsWith("sandbox_workspace_write")));
});

test("hooks flags on every worker", () => {
  const { argv } = codex.command(base);
  const i = argv.indexOf("--enable");
  assert.deepEqual(argv.slice(i, i + 3), ["--enable", "hooks", "--dangerously-bypass-hook-trust"]);
});

test("SubagentStart uses a per-run TOML hook whose command reads stdin", () => {
  const argv = codex.command({ ...base, agentEvent: ["/bin/echo", "/tmp/a b'c", "_agent-event", "r/1"] }).argv;
  const value = argv[argv.findIndex((a) => a.startsWith("hooks.SubagentStart="))]!;
  assert.match(value, /^hooks\.SubagentStart=\[\{hooks=\[\{type="command",command="/);
  const quoted = value.match(/command=("(?:\\.|[^"\\])*")/);
  assert.ok(quoted);
  const command = JSON.parse(quoted[1]!);
  assert.equal(command, "'/bin/echo' '/tmp/a b'\\''c' '_agent-event' 'r/1' 'SubagentStart' '--detail-from-stdin'");
});

test("inboxNudge adds PostToolUse and Stop hooks alongside SubagentStart", () => {
  const nudge = ["/usr/bin/node", "/b.js", "_inbox-pending", "--run", "r1"];
  const argv = codex.command({ ...base, agentEvent: ["/bin/echo", "_agent-event", "r/1"], inboxNudge: nudge }).argv;
  // SubagentStart still present
  const subagentStart = argv[argv.findIndex((a) => a.startsWith("hooks.SubagentStart="))]!;
  assert.match(subagentStart, /^hooks\.SubagentStart=\[\{hooks=\[\{type="command",command="/);
  // PostToolUse added
  const postToolUse = argv[argv.findIndex((a) => a.startsWith("hooks.PostToolUse="))]!;
  assert.match(postToolUse, /^hooks\.PostToolUse=\[\{hooks=\[\{type="command",command="/);
  const postToolUseQuoted = postToolUse.match(/command=("(?:\\.|[^"\\])*")/);
  assert.ok(postToolUseQuoted);
  const postToolUseCommand = JSON.parse(postToolUseQuoted[1]!);
  assert.equal(postToolUseCommand, shellQuoteArgv([...nudge, "--event", "PostToolUse"]));
  // Stop added
  const stop = argv[argv.findIndex((a) => a.startsWith("hooks.Stop="))]!;
  assert.match(stop, /^hooks\.Stop=\[\{hooks=\[\{type="command",command="/);
  const stopQuoted = stop.match(/command=("(?:\\.|[^"\\])*")/);
  assert.ok(stopQuoted);
  const stopCommand = JSON.parse(stopQuoted[1]!);
  assert.equal(stopCommand, shellQuoteArgv([...nudge, "--event", "Stop"]));
});

test("without inboxNudge there are no PostToolUse or Stop hooks", () => {
  const argv = codex.command({ ...base, agentEvent: ["/bin/echo", "_agent-event", "r/1"] }).argv;
  const subagentStartIdx = argv.findIndex((a) => a.startsWith("hooks.SubagentStart="));
  assert.ok(subagentStartIdx !== -1);
  const postToolUseIdx = argv.findIndex((a) => a.startsWith("hooks.PostToolUse="));
  assert.equal(postToolUseIdx, -1);
  const stopIdx = argv.findIndex((a) => a.startsWith("hooks.Stop="));
  assert.equal(stopIdx, -1);
});

test("never danger-full-access or the global bypass", () => {
  for (const access of ["read", "docs", "write"] as const) {
    const s = codex.command({ ...base, access }).argv.join(" ");
    assert.ok(!s.includes("danger-full-access") && !s.includes("dangerously-bypass-approvals"));
    assert.ok(s.includes("--ignore-user-config"));
  }
});

test("brief file: stdin tells the worker to read it", () => {
  assert.equal(codex.command({ ...base, briefFile: "/r/b.md" }).stdin, "You are a writer.\n\nRead your brief from /r/b.md.");
});

test("F10 S12 Codex settings do not register the Claude-only lease hook", () => {
  assert.ok(!codex.command(base).argv.join(" ").includes("_lease-hook"));
});

/**
 * Exact expected argv for an access level. The docs case uses the `docsonly`
 * permission profile rather than plain `-s workspace-write`: that is a
 * controller ruling verified against the real binary, not an implementation
 * guess (docs/research/2026-10-16-runtime-verification.md, "Codex permission
 * profiles [V]", lines ~120-150), and it applies the same on fresh and
 * resume (no `-s`, no `sandbox_mode`, since `default_permissions` and
 * `sandbox_mode`/`-s` cannot be combined).
 */
function expectedArgv(access: "read" | "docs" | "write", resumeSession: string | undefined): string[] {
  const head = resumeSession ? ["codex", "exec", "resume", resumeSession, "--json", "-m", "gpt-6"] : ["codex", "exec", "--json", "-m", "gpt-6"];
  const sandbox =
    access === "docs"
      ? ["-c", 'default_permissions="docsonly"', "-c", 'permissions.docsonly.extends=":read-only"', "-c", 'permissions.docsonly.filesystem={":workspace_roots"={"docs"="write"},":slash_tmp"="write",":tmpdir"="write"}']
      : access === "read"
        ? ["-c", 'default_permissions="readtmp"', "-c", 'permissions.readtmp.extends=":read-only"', "-c", 'permissions.readtmp.filesystem={":slash_tmp"="write",":tmpdir"="write"}']
        : resumeSession ? ["-c", 'sandbox_mode="workspace-write"'] : ["-s", "workspace-write"];
  const rest = ["-c", 'approval_policy="never"', "--skip-git-repo-check", "--ignore-user-config", "--enable", "hooks", "--dangerously-bypass-hook-trust", "-"];
  return [...head, ...sandbox, ...rest];
}

test("S54: fresh x resume x every access level matches the spec's mapping (complete argv)", () => {
  for (const access of ["read", "docs", "write"] as const) {
    for (const resumeSession of [undefined, "sid-9"] as const) {
      const { argv } = codex.command({ ...base, access, ...(resumeSession ? { resumeSession } : {}) });
      assert.deepEqual(argv, expectedArgv(access, resumeSession));
    }
  }
});

test("canProvide: network under read is impossible", () => {
  assert.equal(codex.canProvide("read", { network: true, writable: [], hooks: false }), false);
  assert.equal(codex.canProvide("read", { network: false, writable: [], hooks: false }), true);
  assert.equal(codex.canProvide("write", { network: true, writable: [], hooks: false }), true);
});

test("docs: permission profile, no -s, no sandbox_mode", () => {
  const { argv } = codex.command({ ...base, access: "docs", docsPaths: ["docs/**", "notes"] });
  assert.ok(argv.includes('default_permissions="docsonly"'));
  assert.ok(argv.includes('permissions.docsonly.extends=":read-only"'));
  assert.ok(argv.includes('permissions.docsonly.filesystem={":workspace_roots"={"docs"="write","notes"="write"},":slash_tmp"="write",":tmpdir"="write"}'));
  assert.ok(!argv.includes("-s"));
  assert.ok(!argv.some((a) => a.startsWith("sandbox_mode") || a.startsWith("sandbox_workspace_write")));
  assert.equal(codex.weakerConfinement("docs", ["docs/**", "notes"]), null);
});

test("docs on resume uses the same profile", () => {
  const { argv } = codex.command({ ...base, access: "docs", resumeSession: "s" });
  assert.ok(argv.includes('default_permissions="docsonly"'));
  assert.ok(!argv.some((a) => a.startsWith("sandbox_mode")));
});

test("docs: an absolute docs path goes in the table as an absolute key", () => {
  const { argv } = codex.command({ ...base, access: "docs", docsPaths: ["/w/repo/docs"] });
  assert.ok(argv.includes('permissions.docsonly.filesystem={"/w/repo/docs"="write",":slash_tmp"="write",":tmpdir"="write"}'));
});

// Codex refuses a bare relative key: "filesystem path `_build` must be absolute, use `~/...`, or start with `:`".
test("docs: relative writable grants go under :workspace_roots", () => {
  const { argv } = codex.command({ ...base, access: "docs", grants: { network: false, writable: ["_build", "./deps/"], hooks: false } });
  assert.ok(argv.includes('permissions.docsonly.filesystem={":workspace_roots"={"docs"="write","_build"="write","deps"="write"},":slash_tmp"="write",":tmpdir"="write"}'));
});

test("docs: an unexpressible glob falls back to workspace-write and warns naming the path", () => {
  const { argv } = codex.command({ ...base, access: "docs", docsPaths: ["docs/**", "src/*.md"] });
  assert.deepEqual(argv.slice(5, 7), ["-s", "workspace-write"]);
  assert.ok(!argv.some((a) => a.includes("default_permissions")));
  const w = codex.weakerConfinement("docs", ["docs/**", "src/*.md"]);
  assert.ok(w && w.includes("src/*.md") && !w.includes('"docs/**"'));
});

test("weakerConfinement for docs without docsPaths warns conservatively", () => {
  assert.ok(codex.weakerConfinement("docs"));
});

test("grantWarning is null: network_access already reaches host localhost", () => {
  assert.equal(codex.grantWarning({ network: true, writable: [], hooks: false, host_commands: ["mix test *"] }), null);
});

test("weakerConfinement is null for read and write", () => {
  assert.equal(codex.weakerConfinement("read"), null);
  assert.equal(codex.weakerConfinement("write"), null);
});

test("parse success: input minus cached, cache_read, session", () => {
  const p = codex.parse(fixture("success"));
  assert.equal(p.sessionId, "01a0def7-433f-73e3-8812-1b823e13be3b");
  assert.equal(p.isError, false);
  assert.equal(p.result, "ok");
  assert.deepEqual(p.tokens, { input: 2958, output: 5, cache_read: 11008, cache_write: 0 });
  assert.equal(p.errorKind, undefined);
});

test("parse resume keeps the session id", () => {
  const p = codex.parse(fixture("resume"));
  assert.equal(p.sessionId, "01a0def7-433f-73e3-8812-1b823e13be3b");
  assert.deepEqual(p.tokens, { input: 4746, output: 10, cache_read: 24064, cache_write: 0 });
});

test("parse model_unavailable", () => {
  const p = codex.parse(fixture("model_unavailable"));
  assert.equal(p.isError, true);
  assert.equal(p.errorKind, "model_unavailable");
});

test("parse rate-limited errors", () => {
  for (const result of ["You've hit your usage limit", "429 Too Many Requests", "stream error: exceeded retry limit, last status: 429 Too Many Requests", "rate limit", "unexpected status 402 Payment Required: insufficient balance", "Your credits are exhausted", "HTTP 402", "status code: 402"]) {
    const p = codex.parse(JSON.stringify({ type: "turn.failed", error: { message: result } }));
    assert.equal(p.errorKind, "rate_limited", result);
  }
});

test("an earlier agent message does not decide the error kind of a failed turn", () => {
  const said = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Checked the payment required and rate limit handling." } });
  const failed = JSON.stringify({ type: "turn.failed", error: { message: "stream disconnected before completion" } });
  const p = codex.parse(`${said}\n${failed}`);
  assert.equal(p.isError, true);
  assert.equal(p.result, "Checked the payment required and rate limit handling.");
  assert.equal(p.errorKind, undefined);
  const limited = JSON.stringify({ type: "turn.failed", error: { message: "unexpected status 402 Payment Required" } });
  assert.equal(codex.parse(`${said}\n${limited}`).errorKind, "rate_limited");
  const generic = JSON.stringify({ type: "turn.failed", error: { message: "turn failed" } });
  for (const [message, kind] of [["unexpected status 402 Payment Required", "rate_limited"], ["context_length_exceeded", "context_exceeded"]]) {
    assert.equal(codex.parse(`${JSON.stringify({ type: "error", message })}\n${generic}`).errorKind, kind, message);
  }
});

test("parse context_length_exceeded", () => {
  const msg = JSON.stringify({ type: "error", error: { code: "context_length_exceeded" } });
  const p = codex.parse(`{"type":"thread.started","thread_id":"t"}\n${JSON.stringify({ type: "error", message: msg })}\n`);
  assert.equal(p.errorKind, "context_exceeded");
});

test("parse: reasoning tokens count as output", () => {
  const p = codex.parse('{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":5,"reasoning_output_tokens":9}}\n');
  assert.deepEqual(p.tokens, { input: 80, output: 14, cache_read: 20, cache_write: 0 });
});

test("parse: truncated last line is tolerated and the run is an error", () => {
  const text = fixture("success").trimEnd();
  const p = codex.parse(text.slice(0, text.length - 20));
  assert.equal(p.isError, true);
  assert.deepEqual(p.tokens, { input: 0, output: 0, cache_read: 0, cache_write: 0 });
});

test("parse: non-object JSON lines are skipped", () => {
  const p = codex.parse([
    '{"type":"thread.started","thread_id":"t1"}', "false", "true", "null", "42", '"text"', "[]",
    '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}',
    '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":5}}',
  ].join("\n"));
  assert.equal(p.sessionId, "t1");
  assert.equal(p.result, "ok");
  assert.equal(p.isError, false);
});

test("Fix round 1 Minor: inbox-enabled command is the complete argv and env, not selected flags", () => {
  const c = codex.command({ ...base, inbox: { node: "/usr/bin/node", main: "/w/main.js" } });
  assert.deepEqual(c.argv, [
    "codex", "exec", "--json", "-m", "gpt-6", "-s", "workspace-write",
    "-c", 'mcp_servers.maestro.command="/usr/bin/node"',
    "-c", 'mcp_servers.maestro.args=["/w/main.js","mcp","--worker"]',
    "-c", 'mcp_servers.maestro.env_vars=["MAESTRO_RUN_TOKEN"]',
    "-c", 'mcp_servers.maestro.default_tools_approval_mode="approve"',
    "-c", 'approval_policy="never"', "--skip-git-repo-check", "--ignore-user-config", "--enable", "hooks", "--dangerously-bypass-hook-trust", "-",
  ]);
  assert.deepEqual(c.env, {});
  assert.equal(c.stdin, `You are a writer.\n\n${ROLE_PREAMBLE}\n\nFix the bug.`);
});

test("Task 6: inbox on resume keeps the same injection flags; no prompt is resent", () => {
  const { argv, stdin } = codex.command({ ...base, resumeSession: "sid-1", inbox: { node: "/usr/bin/node", main: "/w/main.js" } });
  assert.ok(argv.includes('mcp_servers.maestro.command="/usr/bin/node"'));
  assert.ok(argv.includes('mcp_servers.maestro.default_tools_approval_mode="approve"'));
  assert.equal(stdin, "Fix the bug.");
});

test("Task 6: without inbox, argv is unchanged", () => {
  const { argv } = codex.command(base);
  assert.ok(!argv.some((a) => a.startsWith("mcp_servers.maestro")));
});

test("view: agent message, command and patch starts only", () => {
  const events = fixture("tool_calls").trim().split("\n").map((l) => JSON.parse(l));
  const lines = events.flatMap((e) => codex.view(e));
  assert.equal(lines[0], "I’ll run the two commands separately, then apply the one-line edit with the patch tool.");
  assert.ok(lines.includes("→ shell /usr/bin/bash -lc 'cat notes.txt'"));
  assert.ok(lines.some((l) => l.startsWith("→ patch update /tmp/")));
  assert.equal(lines.at(-1), "ok");
  assert.deepEqual(codex.view({ type: "turn.completed" }), []);
  assert.deepEqual(codex.view(null), []);
});

test("#299: a daemon URL points the worker MCP at the daemon with its run token, with no stdio server", () => {
  const c = codex.command({ ...base, inbox: { node: "/usr/bin/node", main: "/w/main.js", url: "http://127.0.0.1:47990/mcp" } });
  assert.deepEqual(c.argv, [
    "codex", "exec", "--json", "-m", "gpt-6", "-s", "workspace-write",
    "-c", 'mcp_servers.maestro.url="http://127.0.0.1:47990/mcp"',
    "-c", 'mcp_servers.maestro.bearer_token_env_var="MAESTRO_RUN_TOKEN"',
    "-c", 'mcp_servers.maestro.http_headers={"X-Maestro-Checkout"="/w/repo"}',
    "-c", 'mcp_servers.maestro.default_tools_approval_mode="approve"',
    "-c", 'approval_policy="never"', "--skip-git-repo-check", "--ignore-user-config", "--enable", "hooks", "--dangerously-bypass-hook-trust", "-",
  ]);
  assert.ok(!c.argv.join(" ").includes("--worker"));
  assert.deepEqual(c.env, {});
});

test("#299: the daemon checkout header is TOML-quoted", () => {
  const c = codex.command({ ...base, checkout: '/w/a "b"\\c', inbox: { node: "/usr/bin/node", main: "/w/main.js", url: "http://127.0.0.1:1/mcp" } });
  assert.ok(c.argv.includes('mcp_servers.maestro.http_headers={"X-Maestro-Checkout"="/w/a \\"b\\"\\\\c"}'));
});
