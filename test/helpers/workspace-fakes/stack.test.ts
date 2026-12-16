import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeLeaseGate, createFakeRecipe, createFakeStackSupervisor } from "./stack.ts";

test("fake recipe stays running after start exits, fails health until healthyAfter polls, then stop clears it", async () => {
  const { recipe, runner, calls, running } = createFakeRecipe({ healthyAfter: 2 });
  const worktree = "/repo/.worktrees/w1";
  const env = { PORT: "4100" };

  const started = await runner.run(recipe.start, { cwd: worktree, env });
  assert.equal(started.exitCode, 0);
  assert.equal(running(worktree), true);

  assert.equal((await runner.run(recipe.health, { cwd: worktree, env: {} })).exitCode, 1);
  assert.equal((await runner.run(recipe.health, { cwd: worktree, env: {} })).exitCode, 1);
  assert.equal((await runner.run(recipe.health, { cwd: worktree, env: {} })).exitCode, 0);
  assert.equal(running(worktree), true, "start exiting does not end the stack; only stop does");

  await runner.run(recipe.stop, { cwd: worktree, env: {} });
  assert.equal(running(worktree), false);

  assert.equal(calls[0]?.env.PORT, "4100");
});

test("a non-zero startExit is still recorded and the stack still marks running", async () => {
  const { recipe, runner, running } = createFakeRecipe({ healthyAfter: 0, startExit: 1 });
  const result = await runner.run(recipe.start, { cwd: "/w", env: {} });
  assert.equal(result.exitCode, 1);
  assert.equal(running("/w"), true);
});

test("drive the fake recipe and the fake lease gate together: acquire, start, poll health, stop, release", async () => {
  const { service, held } = createFakeLeaseGate();
  const { recipe, runner, running } = createFakeRecipe({ healthyAfter: 2 });
  const worktree = "/repo/.worktrees/stack-drive";

  const acquired = service.acquire("stack:start:stack-drive");
  if (acquired.state !== "granted") return assert.fail("expected an immediate grant");
  assert.deepEqual(held(), [acquired.lease_id]);

  const start = await runner.run(recipe.start, { cwd: worktree, env: { PORT: "4200" } });
  assert.equal(start.exitCode, 0);
  assert.deepEqual(held(), [acquired.lease_id], "the lease is still held once the start command has exited");

  let healthy = false;
  for (let i = 0; i < 5 && !healthy; i++) {
    healthy = (await runner.run(recipe.health, { cwd: worktree, env: {} })).exitCode === 0;
  }
  assert.equal(healthy, true);

  await runner.run(recipe.stop, { cwd: worktree, env: {} });
  assert.equal(running(worktree), false);
  service.release(acquired.lease_id);
  assert.deepEqual(held(), []);
});

test("held() reads granted lease ids from the leases.db itself, not from in-memory bookkeeping", async () => {
  const { service, held } = createFakeLeaseGate();
  const acquired = service.acquire("held-from-db");
  if (acquired.state !== "granted") return assert.fail("expected an immediate grant");
  assert.deepEqual(held(), [acquired.lease_id]);

  service.release(acquired.lease_id);
  assert.deepEqual(held(), [], "a released lease must disappear from held()");
});

test("held() lists only the granted id when a second acquire queues instead of granting", async () => {
  const { service, held } = createFakeLeaseGate({ cap: 1 });
  const first = service.acquire("queue-me-first");
  if (first.state !== "granted") return assert.fail("expected an immediate grant");
  const second = service.acquire("queue-me-second");
  assert.equal(second.state, "queued");
  assert.deepEqual(held(), [first.lease_id]);
});

test("the fake stack supervisor never hands out the same port to two worktrees", async () => {
  const { supervisor } = createFakeStackSupervisor();
  const a = await supervisor.ensure({ service: "web", worktree: "/repo/.worktrees/a" });
  const b = await supervisor.ensure({ service: "web", worktree: "/repo/.worktrees/b" });
  assert.notEqual(a.ports.web, b.ports.web);

  const aAgain = await supervisor.ensure({ service: "web", worktree: "/repo/.worktrees/a" });
  assert.deepEqual(aAgain.ports, a.ports, "ensure is idempotent for the same worktree+service");
});

test("the fake stack supervisor can be scripted to fail ensure", async () => {
  const { supervisor, calls } = createFakeStackSupervisor({ failEnsure: (input) => (input.service === "db" ? "db image unavailable" : undefined) });
  await assert.rejects(() => supervisor.ensure({ service: "db", worktree: "/repo/.worktrees/a" }), /db image unavailable/);
  await supervisor.ensure({ service: "web", worktree: "/repo/.worktrees/a" });
  assert.deepEqual(calls.map((c) => c.method), ["ensure", "ensure"]);
});
