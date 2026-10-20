import assert from "node:assert/strict";
import { test } from "node:test";
import { claimIssue, issueBranch, issuePrompt, releaseIssue } from "../../src/tracker/claim.ts";
import type { IssueTracker, Ticket } from "../../src/tracker/tracker.ts";

const ticket: Ticket = { ref: "#42", url: "https://github.com/o/r/issues/42", title: "Fix weird / Name!", body: "Details", kind: "bug", severity: null, state: "open", labels: [], assignees: ["bob"] };

test("issue branch and prompt derive from ticket", () => {
  assert.equal(issueBranch(ticket), "fix/42-fix-weird-name");
  assert.equal(issueBranch({ ...ticket, kind: null, title: "!!!" }), "task/42-issue");
  assert.equal(issuePrompt(ticket), "Work on https://github.com/o/r/issues/42: Fix weird / Name!\n\nDetails");
  assert.equal(issuePrompt({ ...ticket, body: "" }), "Work on https://github.com/o/r/issues/42: Fix weird / Name!");
});

test("claim and release use the tracker interface and report failures", async () => {
  const calls: unknown[] = [];
  const tracker = { get: async () => { throw Error("unexpected get"); }, update: async (ref: string, patch: unknown) => { calls.push([ref, patch]); return ticket; }, comment: async (ref: string, body: string) => { calls.push([ref, body]); } } as unknown as IssueTracker;
  assert.deepEqual(await claimIssue(tracker, ticket, { branch: "fix/42-name" }), { ref: "#42", url: ticket.url, claimed: true });
  assert.deepEqual(calls, [["#42", { addAssignees: ["@me"], addLabels: ["status:in-progress"] }], ["#42", "Started on branch `fix/42-name`."]]);
  assert.deepEqual(await claimIssue(tracker, ticket, { branch: "fix/42-name", labels: ["stage:design", "STATUS:IN-PROGRESS", "Stage:Design"] }), { ref: "#42", url: ticket.url, claimed: true });
  assert.deepEqual(calls[2], ["#42", { addAssignees: ["@me"], addLabels: ["status:in-progress", "stage:design"] }]);
  assert.deepEqual(await releaseIssue(tracker, "#42", { merged: false }), { released: true });
  assert.deepEqual(calls.slice(4, 6), [["#42", { removeLabels: ["status:in-progress"] }], ["#42", { removeAssignees: ["@me"] }]]);
  assert.deepEqual(await releaseIssue(tracker, "#42", { merged: true }), { released: true });
  assert.deepEqual(calls[6], ["#42", { removeLabels: ["status:in-progress"] }]);
  const failed = { ...tracker, update: async () => { throw Error("offline\nmore"); } };
  assert.deepEqual(await claimIssue(failed, ticket, { branch: "fix/42-name" }), { ref: "#42", url: ticket.url, claimed: false, error: "offline" });
  assert.deepEqual(await releaseIssue(failed, "#42", { merged: false }), { released: false, error: "offline" });
});

test("release tries assignee removal after label failure and reports the first error", async () => {
  const calls: unknown[] = [];
  const tracker = { update: async (_ref: string, patch: unknown) => {
    calls.push(patch);
    throw Error(calls.length === 1 ? "label failed" : "assignee failed");
  } } as unknown as IssueTracker;
  assert.deepEqual(await releaseIssue(tracker, "#42", { merged: false }), { released: false, error: "label failed" });
  assert.deepEqual(calls, [{ removeLabels: ["status:in-progress"] }, { removeAssignees: ["@me"] }]);
});
