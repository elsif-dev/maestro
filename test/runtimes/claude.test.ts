import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { dispatch } from "../../src/dispatch/launch.ts";
import { resume } from "../../src/dispatch/resume.ts";
import { makeProject } from "../helpers/project.ts";
import { initRepo } from "../helpers/git.ts";
import { tempDir } from "../helpers/tmp.ts";
import { ROLE_PREAMBLE, taskPreamble } from "../../src/inbox/framing.ts";
import { runtimeFor } from "../../src/runtimes/index.ts";
import { shellQuoteArgv } from "../../src/runtimes/runtime.ts";
import type { CommandSpec } from "../../src/runtimes/runtime.ts";

const fixture = (n: string) => readFileSync(new URL(`../fixtures/runtimes/claude/${n}.jsonl`, import.meta.url), "utf8");
const claude = runtimeFor("claude");
const base: CommandSpec = {
  prompt: "You are a writer.", brief: "Fix the bug.", model: "claude-sonnet-5", access: "write",
  grants: { network: false, writable: [], hooks: false }, docsPaths: ["docs"], checkout: "/w/repo",
};
const settingsOf = (argv: string[]) => JSON.parse(argv[argv.indexOf("--settings") + 1]!);

test("issue tools are allowed only with the issues grant", () => {
  const inbox = { node: "/usr/bin/node", main: "/maestro/main.ts" };
  const without = claude.command({ ...base, inbox }).argv;
  const withIssues = claude.command({ ...base, inbox, grants: { ...base.grants, issues: true } }).argv;
  assert.equal(without.includes("mcp__maestro__issue_create"), false);
  for (const name of ["search", "get", "create", "update", "link", "unlink", "comment", "relations"]) {
    assert.ok(withIssues.includes(`mcp__maestro__issue_${name}`));
  }
});

test("#329 a qa run pre-allows qa_result so auto mode never judges it", () => {
  const inbox = { node: "/usr/bin/node", main: "/maestro/main.ts" };
  assert.equal(claude.command({ ...base, inbox }).argv.includes("mcp__maestro__qa_result"), false);
  assert.ok(claude.command({ ...base, inbox, qaResult: true }).argv.includes("mcp__maestro__qa_result"));
});

test("bound task adds the task preamble and task tools after inbox tools", () => {
  const inbox = { node: "/usr/bin/node", main: "/w/main.js" };
  const plain = claude.command({ ...base, inbox });
  const bound = claude.command({ ...base, inbox, task: { tree: "tt_12345678", id: "t_12345678" } });
  const i = bound.argv.indexOf("--allowedTools");
  assert.deepEqual(bound.argv.slice(i + 1), ["mcp__maestro__ask", "mcp__maestro__inbox", "mcp__maestro__send",
    "mcp__maestro__tasks", "mcp__maestro__claim", "mcp__maestro__update_task", "mcp__maestro__add_task"]);
  assert.equal(bound.argv[bound.argv.indexOf("--append-system-prompt") + 1],
    `You are a writer.\n\n${ROLE_PREAMBLE}\n\n${taskPreamble("t_12345678")}`);
  assert.deepEqual(plain.argv.slice(plain.argv.indexOf("--allowedTools") + 1),
    ["mcp__maestro__ask", "mcp__maestro__inbox", "mcp__maestro__send"]);
});

test("resumed tree session keeps the task preamble", () => {
  const c = claude.command({ ...base, inbox: { node: "/usr/bin/node", main: "/w/main.js" },
    task: { tree: "tt_12345678", id: "t_12345678" }, resumeSession: "sid-1" });
  assert.ok(c.argv[c.argv.indexOf("--append-system-prompt") + 1]?.endsWith(taskPreamble("t_12345678")));
});

test("SubagentStart hook shell-quotes its fixed argv and reads detail from stdin", () => {
  const prefix = ["/bin/echo", "/tmp/a b'c", "_agent-event", "r/1"];
  const settings = settingsOf(claude.command({ ...base, agentEvent: prefix }).argv);
  const command = settings.hooks.SubagentStart[0].hooks[0].command;
  assert.equal(settings.hooks.SubagentStart[0].hooks[0].type, "command");
  assert.equal(execFileSync("sh", ["-c", command], { encoding: "utf8" }).trim(),
    "/tmp/a b'c _agent-event r/1 SubagentStart --detail-from-stdin");
  assert.ok(!command.includes("agent_type"));
});

test("inboxNudge adds PostToolUse and Stop hooks alongside SubagentStart", () => {
  const nudge = ["/usr/bin/node", "/b.js", "_inbox-pending", "--run", "r1"];
  const settings = settingsOf(claude.command({ ...base, agentEvent: ["/bin/echo", "_agent-event", "r/1"], inboxNudge: nudge }).argv);
  // SubagentStart still present
  assert.ok(settings.hooks.SubagentStart);
  assert.equal(settings.hooks.SubagentStart[0].hooks[0].type, "command");
  // PostToolUse added
  assert.ok(settings.hooks.PostToolUse);
  assert.equal(settings.hooks.PostToolUse[0].hooks[0].type, "command");
  assert.equal(settings.hooks.PostToolUse[0].hooks[0].command, shellQuoteArgv([...nudge, "--event", "PostToolUse"]));
  // Stop added
  assert.ok(settings.hooks.Stop);
  assert.equal(settings.hooks.Stop[0].hooks[0].type, "command");
  assert.equal(settings.hooks.Stop[0].hooks[0].command, shellQuoteArgv([...nudge, "--event", "Stop"]));
});

test("F10 S12 Claude registers the Bash lease hook and retains existing hooks", () => {
  const leaseHook = ["/usr/bin/node", "/tmp/bin.ts", "_lease-hook"];
  const settings = settingsOf(claude.command({ ...base, agentEvent: ["/usr/bin/node", "/tmp/bin.ts", "_agent-event", "r1"], inboxNudge: ["/usr/bin/node", "/tmp/bin.ts", "_inbox-pending"], leaseHook } as CommandSpec & { leaseHook: string[] }).argv);
  const entry = settings.hooks.PreToolUse[0];
  assert.equal(entry.matcher, "Bash");
  assert.equal(entry.hooks[0].timeout, 5);
  assert.equal(entry.hooks[0].command, shellQuoteArgv(leaseHook));
  assert.ok(settings.hooks.SubagentStart && settings.hooks.PostToolUse && settings.hooks.Stop);
});

test("without inboxNudge there are no PostToolUse or Stop hooks", () => {
  const settings = settingsOf(claude.command({ ...base, agentEvent: ["/bin/echo", "_agent-event", "r/1"] }).argv);
  assert.ok(settings.hooks.SubagentStart);
  assert.equal(settings.hooks.PostToolUse, undefined);
  assert.equal(settings.hooks.Stop, undefined);
});

test("test output runs directory is readable and remains denied for writes without a brief file", () => {
  const runsDir = "/home/me/.maestro/runs";
  const command = claude.command({ ...base, testLogPath: `${runsDir}/run.1.test.log` });
  assert.ok(command.argv.some((arg, i) => arg === "--add-dir" && command.argv[i + 1] === runsDir));
  const settings = settingsOf(command.argv);
  assert.ok(settings.sandbox.filesystem.denyWrite.includes(runsDir));
  assert.ok(command.argv.some((arg) => arg.includes(`Edit(//home/me/.maestro/runs/**)`)));
});

test("fresh write run: exact argv, brief on stdin", () => {
  const c = claude.command(base);
  assert.deepEqual(c.argv, [
    "claude", "-p", "--model", "claude-sonnet-5", "--output-format", "stream-json", "--verbose",
    "--append-system-prompt", "You are a writer.", "--permission-prompts", "none",
    "--settings", JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
      filesystem: { allowWrite: ["/w/repo"] } } }),
    "--permission-mode", "acceptEdits", "--disallowedTools", "Monitor",
  ]);
  assert.equal(c.stdin, "Fix the bug.");
  assert.deepEqual(c.env, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
});

test("resume adds --resume", () => {
  const c = claude.command({ ...base, resumeSession: "sid-1" });
  assert.deepEqual(c.argv.slice(-2), ["--resume", "sid-1"]);
});

test("the first result is the verdict while token usage includes later turns", () => {
  const log = [
    { type: "result", session_id: "first", is_error: false, result: "2075 tests, 0 failures", usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 } },
    { type: "result", session_id: "second", is_error: false, result: "No action required", usage: { input_tokens: 7, output_tokens: 8, cache_read_input_tokens: 9, cache_creation_input_tokens: 10 } },
  ].map(JSON.stringify).join("\n");
  assert.deepEqual(claude.parse(log), {
    result: "2075 tests, 0 failures", isError: false, sessionId: "first",
    tokens: { input: 10, output: 12, cache_read: 14, cache_write: 16 },
  });
});

test("a later error result cannot change the first successful verdict", () => {
  const log = [
    { type: "result", is_error: false, result: "ok" },
    { type: "result", is_error: true, result: "Prompt is too long" },
  ].map(JSON.stringify).join("\n");
  const parsed = claude.parse(log);
  assert.equal(parsed.result, "ok");
  assert.equal(parsed.isError, false);
  assert.equal(parsed.errorKind, undefined);
});

test("read: limited tools, no writes", () => {
  const { argv } = claude.command({ ...base, access: "read" });
  assert.deepEqual(argv.slice(argv.indexOf("--tools"), argv.indexOf("--tools") + 2), ["--tools", "Read,Grep,Glob,Bash"]);
  assert.ok(!argv.includes("--permission-mode"));
  const s = settingsOf(argv);
  assert.equal(s.sandbox.enabled, true);
  assert.equal(s.sandbox.failIfUnavailable, true);
  assert.deepEqual(s.sandbox.filesystem.allowWrite, []);
  assert.deepEqual(s.sandbox.filesystem.denyWrite, ["/w/repo"]);
});

test("docs: Edit/Write on docs_paths, sandbox writes only docs_paths", () => {
  const { argv } = claude.command({ ...base, access: "docs", docsPaths: ["/w/repo/docs", "/w/repo/notes"] });
  assert.equal(argv[argv.indexOf("--allowedTools") + 1],
    "Edit(/w/repo/docs),Write(/w/repo/docs),Edit(/w/repo/notes),Write(/w/repo/notes)");
  assert.equal(argv[argv.indexOf("--tools") + 1], "Read,Grep,Glob,Bash,Edit,Write");
  const s = settingsOf(argv);
  assert.deepEqual(s.sandbox.filesystem.allowWrite, ["/w/repo/docs", "/w/repo/notes"]);
  assert.deepEqual(s.sandbox.filesystem.denyWrite, ["/w/repo"]);
});

test("write: allowWrite is checkout plus writable", () => {
  const s = settingsOf(claude.command({ ...base, grants: { network: false, writable: ["/x/.agents"], hooks: false } }).argv);
  assert.deepEqual(s.sandbox.filesystem.allowWrite, ["/w/repo", "/x/.agents"]);
  assert.equal(s.sandbox.network, undefined);
});

// A relative sandbox path in --settings has no settings file to anchor to, so writable is made absolute.
test("relative writable grants resolve against the checkout", () => {
  const s = settingsOf(claude.command({ ...base, grants: { network: false, writable: ["_build", "./deps/"], hooks: false } }).argv);
  assert.deepEqual(s.sandbox.filesystem.allowWrite, ["/w/repo", "/w/repo/_build", "/w/repo/deps"]);
});

// Live on Claude Code 2.1.303 the checkout's denyWrite beat an allowWrite inside it, so routing skips claude.
test("canProvide: writable grants under docs are impossible", () => {
  const writable = { network: false, writable: ["_build"], hooks: false };
  assert.equal(claude.canProvide("docs", writable), false);
  assert.equal(claude.canProvide("write", writable), true);
  assert.equal(claude.canProvide("docs", { ...base.grants, network: true }), true);
});

test("network grant opens network access and, on macOS, host localhost", () => {
  const { argv } = claude.command({ ...base, grants: { network: true, writable: [], hooks: false } });
  const s = settingsOf(argv);
  assert.deepEqual(s.sandbox.network, { allowedDomains: ["*"], allowLocalBinding: true });
  assert.equal(s.sandbox.excludedCommands, undefined);
  assert.equal(s.permissions, undefined);
  assert.equal(argv[argv.indexOf("--append-system-prompt") + 1], "You are a writer.");
});

test("host_commands run outside the sandbox, pre-approved, and the worker is told how to call them", () => {
  const grants = { network: true, writable: [], hooks: false, host_commands: ["mix test *", "mix ecto.migrate"] };
  const { argv } = claude.command({ ...base, grants });
  const s = settingsOf(argv);
  assert.deepEqual(s.sandbox.excludedCommands, ["mix test *", "mix ecto.migrate"]);
  assert.deepEqual(s.permissions, { allow: ["Bash(mix test *)", "Bash(mix ecto.migrate)"] });
  assert.equal(s.sandbox.allowUnsandboxedCommands, false);
  const prompt = argv[argv.indexOf("--append-system-prompt") + 1]!;
  assert.ok(prompt.startsWith("You are a writer.\n\n"), prompt);
  assert.match(prompt, /`mix test \*`, `mix ecto\.migrate`/);
  assert.match(prompt, /localhost/);
  assert.match(prompt, /on its own/);
  assert.match(prompt, /denies a wrapped call/);
  assert.match(prompt, /already returns its stdout and stderr/);
});

test("host_commands on a docs role run outside the sandbox alongside the docs-path edits", () => {
  const grants = { network: true, writable: [], hooks: false, host_commands: ["mix test *"] };
  const { argv } = claude.command({ ...base, access: "docs", docsPaths: ["docs/**"], grants });
  const s = settingsOf(argv);
  assert.deepEqual(s.sandbox.excludedCommands, ["mix test *"]);
  assert.deepEqual(s.permissions, { allow: ["Bash(mix test *)"] });
  assert.deepEqual(s.sandbox.filesystem.allowWrite, ["docs/**"]);
  assert.equal(argv[argv.indexOf("--allowedTools") + 1], "Edit(docs/**),Write(docs/**)");
});

test("empty host_commands adds nothing", () => {
  const s = settingsOf(claude.command({ ...base, grants: { ...base.grants, host_commands: [] } }).argv);
  assert.equal(s.sandbox.excludedCommands, undefined);
  assert.equal(s.permissions, undefined);
});

test("#415 host_commands add a PreToolUse host guard alongside the lease hook", () => {
  const leaseHook = ["/usr/bin/node", "/tmp/bin.ts", "_lease-hook"];
  const hostGuard = ["/usr/bin/node", "/tmp/bin.ts", "_host-guard"];
  const grants = { network: true, writable: [], hooks: false, host_commands: ["mix test *", "mix ecto.migrate"] };
  const settings = settingsOf(claude.command({ ...base, grants, leaseHook, hostGuard }).argv);
  const entries = settings.hooks.PreToolUse as { matcher?: string; hooks: { command: string; timeout?: number }[] }[];
  assert.equal(entries.length, 2);
  const lease = entries.find((entry) => entry.hooks[0]!.command.includes("_lease-hook"));
  const guard = entries.find((entry) => entry.hooks[0]!.command.includes("_host-guard"));
  assert.ok(lease && guard);
  assert.equal(guard.matcher, "Bash");
  assert.equal(guard.hooks[0]!.timeout, 5);
  assert.equal(guard.hooks[0]!.command,
    shellQuoteArgv([...hostGuard, "--command", "mix test *", "--command", "mix ecto.migrate"]));
  assert.equal(lease.hooks[0]!.command, shellQuoteArgv(leaseHook));
});

test("#415 no host guard entry without host_commands", () => {
  const s = settingsOf(claude.command({ ...base, hostGuard: ["/usr/bin/node", "/tmp/bin.ts", "_host-guard"] }).argv);
  assert.equal(s.hooks, undefined);
});

test("never bypasses permissions", () => {
  for (const access of ["read", "docs", "write"] as const) {
    const j = claude.command({ ...base, access }).argv.join(" ");
    assert.ok(!/bypass|dangerously/i.test(j));
  }
});

test("S26/S40: queue Claude sandbox allows only validated owner worktrees and /tmp", () => {
  const main = tempDir("maestro-queue-sandbox-");
  initRepo(main);
  execFileSync("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  execFileSync("git", ["-C", main, "branch", "-M", "main"]);
  execFileSync("git", ["-C", main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const common = join(main, ".git");
  const owners = ["a", "b"].map((name) => {
    const wt = join(main, ".maestro", "worktrees", name);
    mkdirSync(join(main, ".maestro", "worktrees"), { recursive: true });
    execFileSync("git", ["-C", main, "worktree", "add", "-q", "-b", name, wt]);
    return wt;
  });
  const queueSpec: CommandSpec = { ...base, access: "write", checkout: main,
    runsDir: "/runs", queueWorktrees: owners,
    queueGitPaths: owners.map((_, n) => ({ gitdir: join(common, "worktrees", n === 0 ? "a" : "b"), common, defaultBranch: "main" })),
    grants: { ...base.grants, network: true, queue: true } };
  const { argv } = claude.command(queueSpec);
  const settings = settingsOf(argv);
  assert.equal(settings.sandbox.enabled, true);
  assert.equal(settings.sandbox.failIfUnavailable, true);
  assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
  assert.deepEqual(settings.sandbox.filesystem.allowWrite, [...owners, "/tmp",
    join(common, "worktrees", "a"), join(common, "worktrees", "b"), join(common, "objects"),
    join(common, "refs", "heads"), join(common, "refs", "remotes"), join(common, "logs", "refs")]);
  assert.deepEqual(settings.sandbox.filesystem.denyWrite, ["/runs", join(common, "refs", "heads", "main"),
    join(common, "refs", "heads", "main.lock"), join(common, "logs", "refs", "heads", "main"),
    join(common, "config"), join(common, "hooks"), join(common, "HEAD"), join(common, "index"), join(common, "info")]);
  assert.ok(!settings.sandbox.filesystem.allowWrite.includes(main));
  assert.ok(!argv.some(arg => /dangerously-bypass|bypassPermissions|danger-full-access/.test(arg)));
  for (const wt of owners) assert.ok(argv.filter((arg) => arg === "--add-dir").length >= owners.length);
  const permissionAllow = settings.permissions.allow as string[];
  for (const wt of owners) {
    assert.ok(permissionAllow.includes(`Read(//${wt.replace(/^\/+/, "")}/**)`));
    assert.ok(permissionAllow.includes(`Bash(git -C ${wt}:*)`));
  }
  assert.ok(argv.includes("Bash(gh:*)"));
});

test("S41: Claude queue role allowlists identity, queue operations, and child tools", () => {
  const queueSpec = { ...base, role: "merge-queue", grants: { ...base.grants, queue: true },
    inbox: { node: "/usr/bin/node", main: "/maestro/main.ts" } } as any;
  const argv = claude.command(queueSpec).argv;
  const allowed = argv[argv.indexOf("--allowedTools") + 1] ?? "";
  for (const tool of ["merge_queue_identity", "merge_queue_next", "merge_queue_update", "dispatch", "wait", "stop", "pr_watch", "pr_merge"]) {
    assert.ok(allowed.includes(`mcp__maestro__${tool}`), `${tool} is allowed`);
  }
  assert.ok(allowed.includes("mcp__maestro__pr_push"));
  assert.ok(allowed.includes("mcp__maestro__pr_fetch"));
  assert.ok(allowed.includes("mcp__maestro__worktree_status"));
  assert.ok(argv.includes("--disallowedTools"));
  assert.ok(argv.includes("Bash(gh:*)"));
});

test("large brief goes by file", () => {
  const c = claude.command({ ...base, brief: "x".repeat(200_000), briefFile: "/r/run.brief.md" });
  assert.equal(c.stdin, "Read your brief from /r/run.brief.md.");
});

test("Important 5: a brief by file grants --add-dir on the runs directory, so a worktree cwd can still read it", () => {
  const c = claude.command({ ...base, brief: "x".repeat(200_000), briefFile: "/r/run.brief.md" });
  assert.equal(c.argv[c.argv.indexOf("--add-dir") + 1], "/r");
});

test("no briefFile: no --add-dir is granted", () => {
  const c = claude.command(base);
  assert.ok(!c.argv.includes("--add-dir"));
});

test("brief file runs directory is denied for filesystem and Edit/Write tools at every access level", () => {
  for (const access of ["read", "docs", "write"] as const) {
    const argv = claude.command({ ...base, access, briefFile: "/r/run.brief.md" }).argv;
    const filesystem = settingsOf(argv).sandbox.filesystem;
    assert.ok(filesystem.denyWrite.includes("/r"), `${access} denyWrite includes runs directory`);
    assert.ok(argv.includes("--disallowedTools"), `${access} has tool deny rules`);
    assert.deepEqual(argv.slice(argv.lastIndexOf("--disallowedTools") + 1, argv.lastIndexOf("--disallowedTools") + 3),
      ["Edit(//r/**)", "Write(//r/**)"]);
  }
});

/** Exact expected argv for an access level, built the same way sandboxSettings/accessFlags in src do. */
function expectedArgv(access: "read" | "docs" | "write", resumeSession: string | undefined): string[] {
  const filesystem =
    access === "write" ? { allowWrite: [base.checkout] }
      : access === "docs" ? { allowWrite: ["docs"], denyWrite: [base.checkout] }
        : { allowWrite: [], denyWrite: [base.checkout] };
  const settings = JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, filesystem } });
  const accessFlags =
    access === "read" ? ["--tools", "Read,Grep,Glob,Bash"]
      : access === "docs" ? ["--tools", "Read,Grep,Glob,Bash,Edit,Write", "--allowedTools", "Edit(docs),Write(docs)"]
        : ["--permission-mode", "acceptEdits"];
  return [
    "claude", "-p", "--model", "claude-sonnet-5", "--output-format", "stream-json", "--verbose",
    "--append-system-prompt", "You are a writer.", "--permission-prompts", "none",
    "--settings", settings, ...accessFlags, "--disallowedTools", "Monitor", ...(resumeSession ? ["--resume", resumeSession] : []),
  ];
}

test("S54: fresh x resume x every access level matches the spec's mapping (complete argv)", () => {
  for (const access of ["read", "docs", "write"] as const) {
    for (const resumeSession of [undefined, "sid-9"] as const) {
      const c = claude.command({ ...base, access, ...(resumeSession ? { resumeSession } : {}) });
      assert.deepEqual(c.argv, expectedArgv(access, resumeSession));
    }
  }
});

test("adapter facts", () => {
  assert.equal(claude.name, "claude");
  assert.equal(claude.promptCountsTowardContext, true);
  for (const a of ["read", "docs", "write"] as const) assert.equal(claude.canProvide(a, base.grants), true);
  assert.equal(claude.weakerConfinement("docs"), null);
  assert.equal(claude.grantWarning(base.grants), null);
  assert.match(claude.grantWarning({ ...base.grants, host_commands: ["mix test *"] })!, /`mix test \*` outside its sandbox/);
});

test("parse success", () => {
  const p = claude.parse(fixture("success"));
  assert.equal(p.result, "ok");
  assert.equal(p.isError, false);
  assert.equal(p.model, "claude-sonnet-5");
  assert.equal(p.sessionId, "45e89dbc-14eb-46fc-9fa1-30983a29202c");
  assert.deepEqual(p.tokens, { input: 2, output: 4, cache_read: 10221, cache_write: 14853 });
  assert.equal(p.errorKind, undefined);
});

test("parse resume keeps the session id", () => {
  assert.equal(claude.parse(fixture("resume")).sessionId, "45e89dbc-14eb-46fc-9fa1-30983a29202c");
});

test("parse model_unavailable", () => {
  const p = claude.parse(fixture("model_unavailable"));
  assert.equal(p.isError, true);
  assert.equal(p.errorKind, "model_unavailable");
});

test("parse rate-limited results", () => {
  for (const result of ["Claude AI usage limit reached|1760000000", "You've hit your limit · resets 3pm", 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}', "Credit balance is too low", "API Error: 402 Payment Required"]) {
    const p = claude.parse(JSON.stringify({ type: "result", is_error: true, result }));
    assert.equal(p.errorKind, "rate_limited", result);
  }
});

test("parse does not take a bare 429 for a rate limit", () => {
  const p = claude.parse(JSON.stringify({ type: "result", is_error: true, result: "Build failed at src/app.ts line 429" }));
  assert.equal(p.errorKind, undefined);
});

test("parse context_exceeded", () => {
  const p = claude.parse(`{"type":"result","is_error":true,"result":"Prompt is too long","session_id":"s1"}\n`);
  assert.equal(p.errorKind, "context_exceeded");
});

test("parse tolerates a truncated last line", () => {
  const full = fixture("success").trimEnd();
  const p = claude.parse(full.slice(0, full.length - 40));
  assert.equal(p.isError, true);
  assert.equal(p.sessionId, "45e89dbc-14eb-46fc-9fa1-30983a29202c");
  assert.deepEqual(p.tokens, { input: 0, output: 0, cache_read: 0, cache_write: 0 });
});

test("recorded runs are not context_exceeded", () => {
  for (const n of ["success", "resume", "model_unavailable"]) assert.notEqual(claude.parse(fixture(n)).errorKind, "context_exceeded");
});

test("Fix round 1 Minor: inbox-enabled command is the complete argv and env, not selected flags", () => {
  const c = claude.command({ ...base, inbox: { node: "/usr/bin/node", main: "/w/main.js", url: "${MAESTRO_MCP_URL}" } });
  const prompt = `You are a writer.\n\n${ROLE_PREAMBLE}`;
  const settings = JSON.stringify({
    sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, filesystem: { allowWrite: ["/w/repo"] } },
  });
  const mcpConfig = JSON.stringify({
    mcpServers: {
      maestro: {
        type: "http",
        url: "${MAESTRO_MCP_URL}",
        headers: { Authorization: "Bearer ${MAESTRO_RUN_TOKEN}", "X-Maestro-Checkout": "/w/repo" },
      },
    },
  });
  assert.deepEqual(c.argv, [
    "claude", "-p", "--model", "claude-sonnet-5", "--output-format", "stream-json", "--verbose",
    "--append-system-prompt", prompt, "--permission-prompts", "none",
    "--settings", settings,
    "--permission-mode", "acceptEdits", "--disallowedTools", "Monitor",
    "--mcp-config", mcpConfig, "--strict-mcp-config",
    "--allowedTools", "mcp__maestro__ask", "mcp__maestro__inbox", "mcp__maestro__send",
  ]);
  assert.deepEqual(c.env, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
  assert.equal(c.stdin, "Fix the bug.");
});

test("S23: claude worker HTTP MCP config carries checkout and never leaks its bearer", async () => {
  const c = claude.command({ ...base, inbox: { node: "/usr/bin/node", main: "/w/main.js", url: "${MAESTRO_MCP_URL}" } });
  const argv = c.argv;
  const config = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!);
  const entry = config.mcpServers.maestro;
  assert.equal(entry.type, "http");
  assert.equal(entry.url, "${MAESTRO_MCP_URL}");
  assert.equal(entry.headers["X-Maestro-Checkout"], "/w/repo");
  assert.equal(entry.headers.Authorization, "Bearer ${MAESTRO_RUN_TOKEN}");
  assert.deepEqual(Object.keys(entry.headers).sort(), ["Authorization", "X-Maestro-Checkout"]);
  const project = makeProject();
  const report = await dispatch(project.ctx({ mcpDaemon: async () => ({ url: "http://127.0.0.1:47990/mcp" }) }),
    { role: "top", brief: "Inspect the project.", cwd: project.root, detach: false });
  assert.ok("run_id" in report);
  const attempt = project.store.getAttempt(report.run_id, 1)!;
  const rawToken = attempt.env.MAESTRO_RUN_TOKEN;
  assert.ok(rawToken);
  const call = project.calls("claude")[0]!;
  assert.equal(call.env.MAESTRO_RUN_TOKEN, rawToken);
  const dispatchedConfig = JSON.parse(call.argv[call.argv.indexOf("--mcp-config") + 1]!);
  assert.equal(dispatchedConfig.mcpServers.maestro.url, "http://127.0.0.1:47990/mcp");
  assert.ok(!call.argv.join(" ").includes(rawToken));
  assert.ok(!call.stdin.includes(rawToken));
  assert.ok(!readFileSync(attempt.log_path, "utf8").includes(rawToken));
  assert.ok(!JSON.stringify(report).includes(rawToken));
});

test("each Claude dispatch ensures a fresh daemon URL without caching it on ctx.env", async () => {
  const project = makeProject();
  const urls = ["http://127.0.0.1:48021/mcp", "http://127.0.0.1:48022/mcp"];
  let ensures = 0;
  const ctx = project.ctx({ mcpDaemon: async () => ({ url: urls[ensures++]! }) });
  for (let n = 0; n < 2; n++) {
    await dispatch(ctx, { role: "top", brief: `Pass ${n}.`, cwd: project.root, detach: false });
  }
  assert.equal(ensures, 2);
  assert.equal(ctx.env.MAESTRO_MCP_URL, undefined);
  for (const [i, call] of project.calls("claude").entries()) {
    const config = JSON.parse(call.argv[call.argv.indexOf("--mcp-config") + 1]!);
    assert.equal(config.mcpServers.maestro.url, urls[i]);
  }
});

test("Claude resume ensures the daemon again and uses its fresh URL", async () => {
  const project = makeProject();
  const urls = ["http://127.0.0.1:48001/mcp", "http://127.0.0.1:48002/mcp"];
  let ensures = 0;
  const ctx = project.ctx({ mcpDaemon: async () => ({ url: urls[ensures++]! }) });
  const parent = await dispatch(ctx, { role: "top", brief: "First pass.", cwd: project.root, detach: false });
  assert.ok("run_id" in parent);
  const continued = await resume(ctx, { runId: parent.run_id, brief: "Continue.", detach: false });
  assert.ok("run_id" in continued);
  assert.equal(ensures, 2);
  const resumed = project.store.getAttempt(continued.run_id, 1);
  assert.ok(resumed);
  const calls = project.calls("claude");
  const config = JSON.parse(calls.at(-1)!.argv[calls.at(-1)!.argv.indexOf("--mcp-config") + 1]!);
  assert.equal(config.mcpServers.maestro.url, urls[1]);
});

test("Claude automatic retry ensures the daemon again and uses its fresh URL", async () => {
  const project = makeProject();
  project.bin("claude", { stdout: fixture("success"),
    byArgs: { "claude-sonnet-5": { stdout: fixture("model_unavailable"), status: 1 } } });
  const urls = ["http://127.0.0.1:48011/mcp", "http://127.0.0.1:48012/mcp"];
  let ensures = 0;
  const report = await dispatch(project.ctx({ mcpDaemon: async () => ({ url: urls[ensures++]! }) }),
    { role: "ts-writer", brief: "Inspect the project.", cwd: project.root, detach: false });
  assert.ok("run_id" in report);
  assert.equal(ensures, 2);
  const calls = project.calls("claude");
  assert.equal(calls.length, 2);
  const retryConfig = JSON.parse(calls[1]!.argv[calls[1]!.argv.indexOf("--mcp-config") + 1]!);
  assert.equal(retryConfig.mcpServers.maestro.url, urls[1]);
});

test("Task 6: without inbox, argv and prompt are unchanged", () => {
  const { argv } = claude.command(base);
  assert.ok(!argv.includes("--mcp-config"));
  assert.ok(!argv.includes("--strict-mcp-config"));
  const prompt = argv[argv.indexOf("--append-system-prompt") + 1]!;
  assert.ok(!prompt.includes(ROLE_PREAMBLE));
});

test("runtimeFor throws on unknown", () => {
  assert.throws(() => runtimeFor("nope"), /Unknown runtime: nope/);
});

test("sessionEnd is true only for a result event", () => {
  assert.equal(claude.sessionEnd?.()({ type: "result", is_error: false, result: "ok" }), true);
  for (const ev of [{ type: "assistant" }, { type: "system", subtype: "task_notification" }, null, "result", []]) {
    assert.equal(claude.sessionEnd?.()(ev), false);
  }
});

const bgTasks = (ids: string[]) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((task_id) => ({ task_id, task_type: "local_bash" })) });

test("#352 a result while background tasks are pending does not end the session", () => {
  const ends = claude.sessionEnd!();
  assert.equal(ends(bgTasks(["b1"])), false);
  assert.equal(ends({ type: "result", is_error: false, num_turns: 40, result: "I'll wait for the background task notification." }), false);
  assert.equal(ends(bgTasks([])), false);
  assert.equal(ends({ type: "result", is_error: false, num_turns: 45, result: "Done, committed." }), true);
});

test("#352 a resumed session's zero-turn notification replay does not end the session", () => {
  const ends = claude.sessionEnd!();
  assert.equal(ends({ type: "result", is_error: false, num_turns: 0, duration_api_ms: 0, result: "" }), false);
  assert.equal(ends({ type: "result", is_error: false, num_turns: 3, result: "Continued and committed." }), true);
  assert.equal(claude.sessionEnd!()({ type: "result", is_error: true, num_turns: 0, result: "Prompt is too long" }), true);
});

test("#352 parse skips a waiting result and a zero-turn replay for the real final result", () => {
  const log = [
    { type: "system", subtype: "init", session_id: "s1", model: "claude-sonnet-5" },
    { type: "result", is_error: false, num_turns: 0, result: "", usage: { input_tokens: 0, output_tokens: 0 } },
    bgTasks(["b1"]),
    { type: "result", is_error: false, num_turns: 9, result: "I'll wait for the background `mix test` run.", usage: { input_tokens: 1, output_tokens: 2 } },
    bgTasks([]),
    { type: "result", is_error: false, num_turns: 12, result: "All green; committed.", usage: { input_tokens: 3, output_tokens: 4 } },
  ].map((e) => JSON.stringify(e)).join("\n");
  const parsed = claude.parse(log);
  assert.equal(parsed.result, "All green; committed.");
  assert.equal(parsed.isError, false);
  assert.deepEqual(parsed.tokens, { input: 4, output: 6, cache_read: 0, cache_write: 0 });
});

test("#352 a stream with no final result is an error that keeps the first result's text", () => {
  const log = [bgTasks(["b1"]), { type: "result", is_error: false, num_turns: 9, result: "I'll wait." }].map((e) => JSON.stringify(e)).join("\n");
  const parsed = claude.parse(log);
  assert.equal(parsed.result, "I'll wait.");
  assert.equal(parsed.isError, true);
});

test("#352 claude workers cannot start background tasks or monitors", () => {
  const c = claude.command(base);
  assert.equal(c.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
  assert.ok(c.argv.some((arg, i) => arg === "--disallowedTools" && c.argv[i + 1] === "Monitor"));
});

test("#314 a worker gated by the lease hook is allowed the four lease tools", () => {
  const inbox = { node: "/usr/bin/node", main: "/w/main.js", url: "http://127.0.0.1:1/mcp" };
  const lease = ["mcp__maestro__lease_acquire", "mcp__maestro__lease_poll", "mcp__maestro__lease_cancel", "mcp__maestro__lease_release"];
  const gated = claude.command({ ...base, inbox, leaseHook: ["/usr/bin/node", "/w/main.js", "_lease-hook"] }).argv;
  const allowed = gated.slice(gated.indexOf("--allowedTools") + 1);
  for (const name of lease) assert.ok(allowed.includes(name), `${name} missing from the allowlist`);
  const queue = claude.command({ ...base, inbox, leaseHook: ["/usr/bin/node", "/w/main.js", "_lease-hook"], grants: { ...base.grants, queue: true } }).argv;
  for (const name of lease) assert.ok(queue[queue.indexOf("--allowedTools") + 1]!.split(",").includes(name), `${name} missing from the queue allowlist`);
  const ungated = claude.command({ ...base, inbox }).argv;
  assert.ok(!ungated.some(arg => arg.startsWith("mcp__maestro__lease_")), "no lease hook, no lease tools");
});

test("#323 every access level auto-allows sandboxed Bash, since --permission-prompts none denies anything that asks", () => {
  const queue = { ...base.grants, queue: true };
  for (const spec of [base, { ...base, access: "read" as const }, { ...base, access: "docs" as const }, { ...base, grants: queue, queueWorktrees: ["/w/owner"] }]) {
    const s = settingsOf(claude.command(spec).argv);
    assert.equal(s.sandbox.autoAllowBashIfSandboxed, true, spec.access);
    assert.equal(s.sandbox.allowUnsandboxedCommands, false, spec.access);
  }
});
