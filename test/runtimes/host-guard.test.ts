import { test } from "node:test";
import assert from "node:assert/strict";
import { hostGuardDecision } from "../../src/runtimes/host-guard.ts";

const payload = (command: string, tool = "Bash", key: "tool_input" | "toolInput" = "tool_input") => ({
  tool_name: tool,
  [key]: { command },
});
const deny = (command: string, patterns = ["mix test *"]) => hostGuardDecision(payload(command), patterns);
const allowed = (command: string, patterns = ["mix test *"]) => assert.equal(deny(command, patterns), null, command);

test("#415 a host command wrapped in a pipe is denied", () => {
  for (const command of [
    "mix test a_test.exs 2>&1 | tail -150",
    "mix compile --warnings-as-errors 2>&1 | tail -60",
  ]) {
    const decision = deny(command, ["mix test *", "mix *"]);
    assert.ok(decision, command);
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /mix (test a_test\.exs|compile --warnings-as-errors)/);
    assert.match(decision.permissionDecisionReason, /host_commands/);
  }
});

test("#415 a host command wrapped in a redirect, chain, env prefix or command substitution is denied", () => {
  for (const command of ["mix test > out.txt", "cd apps/x && mix test", "MIX_ENV=test mix test", "echo $(mix test)"]) {
    assert.equal(deny(command)?.permissionDecision, "deny", command);
  }
});

test("#415 a bare host command and an exact pattern are allowed", () => {
  allowed("mix test a_test.exs");
  allowed("mix", ["mix *"]);
  allowed("mix ecto.migrate", ["mix ecto.migrate"]);
  allowed("mix test --only \"a|b\"");
});

test("#415 commands that are not host commands are left alone", () => {
  allowed("mixer foo | tail");
  allowed("npm test | tail");
  allowed("git log | head", ["mix *"]);
  allowed("mix ecto.migrate --force", ["mix ecto.migrate"]);
});

test("#415 only Bash calls with a non-empty command are inspected", () => {
  assert.equal(hostGuardDecision(payload("mix test | tail", "Read"), ["mix test *"]), null);
  assert.equal(hostGuardDecision({ tool_name: "Bash", tool_input: { command: "" } }, ["mix test *"]), null);
  assert.equal(hostGuardDecision({ tool_name: "Bash", tool_input: {} }, ["mix test *"]), null);
  assert.equal(hostGuardDecision({ tool_name: "Bash" }, ["mix test *"]), null);
  assert.equal(hostGuardDecision("{not json", ["mix test *"]), null);
  assert.equal(hostGuardDecision(null, ["mix test *"]), null);
});

test("#415 a command substitution inside double quotes is still wrapped, but a single-quoted one is literal", () => {
  assert.equal(deny('echo "$(mix test)"')?.permissionDecision, "deny");
  allowed("echo '$(mix test)'");
});

test("#415 wildcards anchor the whole command and a trailing wildcard matches the bare command", () => {
  assert.equal(deny("mixer foo | tail", ["mix *"]), null);
  allowed("mix", ["mix *"]);
  allowed("mix test", ["mix *"]);
});

test("#415 env prefix and camelCase tool input are accepted", () => {
  const decision = hostGuardDecision(payload("MIX_ENV=test mix test | tail", "Bash", "toolInput"), ["mix test *"]);
  assert.equal(decision?.permissionDecision, "deny");
});

test("#415 a host command inside backtick substitution is denied, but a single-quoted backtick is literal", () => {
  for (const command of ["echo `mix test`", "RESULT=`mix test a_test.exs`", "echo \"`mix test`\""]) {
    assert.equal(deny(command)?.permissionDecision, "deny", command);
  }
  allowed("echo '`mix test`'");
});
