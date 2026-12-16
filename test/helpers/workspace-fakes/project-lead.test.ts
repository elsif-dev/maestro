import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeProjectLead } from "./project-lead.ts";

test("proposeServices returns the scripted value and records the call", async () => {
  const { lead, calls } = createFakeProjectLead({ proposeServices: ["billing", "web"] });
  const result = await lead.proposeServices({ projectId: "p1", description: "d", candidates: ["billing", "web", "auth"] });
  assert.deepEqual(result, ["billing", "web"]);
  assert.deepEqual(calls, [{ method: "proposeServices", args: { projectId: "p1", description: "d", candidates: ["billing", "web", "auth"] } }]);
});

test("a scripted proposal may name a service outside candidates, so the caller can be tested for rejecting it", async () => {
  const { lead } = createFakeProjectLead({ proposeServices: ["not-a-candidate"] });
  const result = await lead.proposeServices({ projectId: "p1", description: "d", candidates: ["billing"] });
  assert.deepEqual(result, ["not-a-candidate"]);
});

test("a function script computes the response from the input", async () => {
  const { lead } = createFakeProjectLead({
    pinContract: (input) => ({ path: `contracts/${input.projectId}.json`, additive: true }),
  });
  const result = await lead.pinContract({ projectId: "p9", services: ["a", "b"] });
  assert.deepEqual(result, { path: "contracts/p9.json", additive: true });
});

test("a function script can vary its answer call to call using its own state", async () => {
  const answers = ["hold", "resume"] as const;
  let calls = 0;
  const { lead } = createFakeProjectLead({ onLandingFailure: () => answers[Math.min(calls++, answers.length - 1)]! });
  assert.equal(await lead.onLandingFailure({ projectId: "p", service: "s", reason: "r" }), "hold");
  assert.equal(await lead.onLandingFailure({ projectId: "p", service: "s", reason: "r" }), "resume");
  assert.equal(await lead.onLandingFailure({ projectId: "p", service: "s", reason: "r" }), "resume");
});

test("an unscripted method throws a clear error", async () => {
  const { lead } = createFakeProjectLead({});
  await assert.rejects(() => lead.splitWork({ projectId: "p", services: ["a"] }), /no scripted response for splitWork/);
});
