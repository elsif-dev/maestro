import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeGh, type FakeGhState } from "../helpers/fake-gh.ts";
import { githubTracker } from "../../src/tracker/github.ts";
import { SEVERITIES } from "../../src/tracker/severity.ts";
import { PRIORITIES } from "../../src/tracker/priority.ts";
import { STAGE_LABELS } from "../../src/tracker/stages.ts";
import { IN_PROGRESS_LABEL } from "../../src/tracker/claim.ts";
import { TrackerError, TrackerUnavailable } from "../../src/tracker/tracker.ts";

function fixture(t: { after: (fn: () => void) => void }, init?: Partial<FakeGhState>) {
  const dir = mkdtempSync(join(tmpdir(), "github-tracker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGh(dir, init);
  return { fake, tracker: githubTracker({ repo: "o/r", env: { PATH: process.env.PATH ?? "" }, bin: fake.bin }) };
}
const label = (name: string) => ({ name, color: "123456", description: "" });

test("detect on a user repo", async t => {
  const { tracker } = fixture(t, { labels: [label("bug"), label("type:epic")] });
  assert.deepEqual(await tracker.detect(), [
    { kind: "epic", via: "label", name: "type:epic" }, { kind: "feature", via: "missing" },
    { kind: "task", via: "missing" }, { kind: "bug", via: "label", name: "bug" },
  ]);
  assert.equal(tracker.capabilities.has("types"), false);
});

test("detect on an org repo", async t => {
  const { tracker } = fixture(t, { owner: "Organization", issueTypes: [
    { name: "Task", isEnabled: true }, { name: "Bug", isEnabled: true }, { name: "Feature", isEnabled: false },
  ] });
  assert.deepEqual(await tracker.detect(), [
    { kind: "epic", via: "missing" }, { kind: "feature", via: "missing" },
    { kind: "task", via: "type", name: "Task" }, { kind: "bug", via: "type", name: "Bug" },
  ]);
  assert.equal(tracker.capabilities.has("types"), true);
});

test("detect prefers type:<kind> over bare labels and matches case insensitively", async t => {
  const { tracker } = fixture(t, { labels: [label("bug"), label("Type:Bug")] });
  assert.deepEqual((await tracker.detect())[3], { kind: "bug", via: "label", name: "Type:Bug" });
  const other = fixture(t, { labels: [label("Bug")] });
  assert.deepEqual((await other.tracker.detect())[3], { kind: "bug", via: "label", name: "Bug" });
});

test("detect is cached", async t => {
  const { tracker, fake } = fixture(t);
  await tracker.detect(); await tracker.detect();
  assert.equal(fake.calls().filter(c => c.argv.includes("graphql")).length, 1);
  for (const call of fake.calls()) {
    const header = call.argv.indexOf("-H");
    assert.equal(call.argv[header + 1], "Accept: application/vnd.github+json");
  }
});

for (const response of ["malformed", "empty"] as const) {
  test(`setup preserves a 422 TrackerError when duplicate response is ${response}`, async t => {
    const { tracker, fake } = fixture(t, { labels: [label("severity:0")] });
    fake.set({ duplicateResponse: response });
    await assert.rejects(tracker.setup(), error => {
      assert.ok(error instanceof TrackerError);
      assert.equal(error.code, "invalid");
      assert.match(error.message, /HTTP 422/);
      return true;
    });
  });
}

test("setup creates missing kind, severity, priority, and security labels and is idempotent", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug")] });
  assert.deepEqual((await tracker.setup()).map(s => s.via), ["label", "label", "label", "label"]);
  assert.deepEqual(fake.state().labels.map(l => l.name), ["bug", "type:epic", "type:feature", "type:task", "severity:0", "severity:1", "severity:2", "severity:3", "priority:0", "priority:1", "priority:2", "priority:3", "security", ...STAGE_LABELS, IN_PROGRESS_LABEL]);
  assert.equal(fake.state().labels.find(l => l.name === IN_PROGRESS_LABEL)?.description, "Maestro: work in progress");
  for (const stage of STAGE_LABELS) assert.equal(fake.state().labels.find(l => l.name === stage)?.description, "Maestro feature stage");
  for (const severity of SEVERITIES) {
    assert.equal(fake.state().labels.find(l => l.name === `severity:${severity.level}`)?.description,
      `${severity.name}: ${severity.definition}`.slice(0, 100));
  }
  for (const priority of PRIORITIES) {
    assert.equal(fake.state().labels.find(l => l.name === `priority:${priority.level}`)?.description,
      `${priority.name}: ${priority.definition}`.slice(0, 100));
  }
  assert.equal(fake.state().labels.find(l => l.name === "security")?.description, "Security bug; always P0");
  await tracker.setup();
  assert.equal(fake.state().labels.length, 14 + STAGE_LABELS.length);
  for (const stage of STAGE_LABELS) {
    assert.equal(posts(fake.calls(), "labels").filter(call => bodyOf(call).name === stage).length, 1);
  }
});

test("setup skips existing priority and security labels", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("Priority:1"), label("Security")] });
  await tracker.setup();
  assert.equal(fake.state().labels.filter(l => l.name.toLowerCase() === "priority:1").length, 1);
  assert.equal(fake.state().labels.filter(l => l.name.toLowerCase() === "security").length, 1);
  assert.equal(posts(fake.calls(), "labels").filter(c => ["priority:1", "security"].includes(String(bodyOf(c).name).toLowerCase())).length, 0);
});

test("comment posts the exact body and rejects pull requests", async t => {
  const { tracker, fake } = fixture(t, { issues: [issue(1), issue(2, [], null, { pull_request: true })] });
  const body = "hi `$(x)`\n";
  await tracker.comment("#1", body);
  assert.deepEqual(fake.state().issues[0]?.comments, [body]);
  assert.deepEqual(bodyOf(posts(fake.calls(), "issues/1/comments")[0]!), { body });
  await assert.rejects(tracker.comment("#2", body), e => e instanceof TrackerError && e.code === "not_found");
  assert.deepEqual(fake.state().issues[1]?.comments, undefined);
});

test("update replaces and clears assignees, resolves @me once, and deduplicates", async t => {
  const { tracker, fake } = fixture(t, { issues: [issue(1)] });
  assert.deepEqual((await tracker.get("#1")).assignees, []);
  assert.deepEqual((await tracker.update("#1", { assignees: ["@me", "bob"] })).assignees, ["me", "bob"]);
  assert.deepEqual(bodyOf(fake.calls().find(c => c.argv.includes("PATCH"))!).assignees, ["me", "bob"]);
  assert.deepEqual((await tracker.update("#1", { assignees: [] })).assignees, []);
  assert.deepEqual((await tracker.update("#1", { assignees: ["@me"] })).assignees, ["me"]);
  assert.deepEqual((await tracker.update("#1", { assignees: ["me", "@me"] })).assignees, ["me"]);
  assert.equal(fake.calls().filter(c => c.argv.includes("user")).length, 1);
});

test("update removes @me case insensitively from current or replacement assignees", async t => {
  const { tracker, fake } = fixture(t, { issues: [issue(1, [], null, { assignees: ["ME", "bob"] })] });
  assert.deepEqual((await tracker.update("#1", { removeAssignees: ["@me"] })).assignees, ["bob"]);
  assert.deepEqual((await tracker.update("#1", { assignees: ["@me", "alice"], removeAssignees: ["@me"] })).assignees, ["alice"]);
  assert.equal(fake.calls().filter(c => c.argv.includes("user")).length, 1);
});

test("add and remove assignees use atomic endpoints without replacing other users", async t => {
  const { tracker, fake } = fixture(t, { issues: [issue(1, [], null, { assignees: ["bob", "charlie"] })] });
  assert.deepEqual((await tracker.update("#1", { addAssignees: ["@me"] })).assignees, ["bob", "charlie", "me"]);
  assert.deepEqual((await tracker.update("#1", { removeAssignees: ["@me"] })).assignees, ["bob", "charlie"]);
  const calls = fake.calls().filter(c => c.argv.includes("repos/o/r/issues/1/assignees"));
  assert.deepEqual(calls.map(c => [c.argv[c.argv.indexOf("--method") + 1], bodyOf(c)]), [["POST", { assignees: ["me"] }], ["DELETE", { assignees: ["me"] }]]);
  assert.equal(fake.calls().filter(c => c.argv.includes("PATCH")).length, 0);
});

test("issue URL accepts configured owner/repo in different case", async t => {
  const { tracker } = fixture(t, { issues: [issue(1)] });
  assert.equal((await tracker.get("https://github.com/O/R/issues/1")).ref, "#1");
});

test("removing an absent label succeeds and leaves other labels", async t => {
  const { tracker, fake } = fixture(t, { issues: [issue(1, ["stage:design"])] });
  assert.deepEqual((await tracker.update("#1", { removeLabels: [IN_PROGRESS_LABEL] })).labels, ["stage:design"]);
  assert.equal(fake.calls().some(c => c.argv.includes("DELETE") && c.argv.some(arg => arg.includes("/labels/"))), false);
});

test("concurrent @me updates share one user lookup", async t => {
  const { tracker, fake } = fixture(t, { issues: [issue(1), issue(2)] });
  const tickets = await Promise.all([
    tracker.update("#1", { assignees: ["@me"] }),
    tracker.update("#2", { assignees: ["@me"] }),
  ]);
  assert.deepEqual(tickets.map(ticket => ticket.assignees), [["me"], ["me"]]);
  assert.equal(fake.calls().filter(c => c.argv.includes("user")).length, 1);
});

test("empty stdout is parsed as an empty object", async t => {
  const { fake } = fixture(t, { issues: [{
    id: 1, number: 1, title: "issue", body: "", state: "open", labels: ["bug"], type: null,
    html_url: "https://github.com/o/r/issues/1",
  }] });
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(fake.bin, ["api", "--method", "DELETE", "repos/o/r/issues/1/labels/bug"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.deepEqual(fake.state().issues[0]?.labels, []);
  // The adapter's DELETE path is covered when Task 3 implements update.
});

test("unavailable gh is TrackerUnavailable", async t => {
  const { tracker } = fixture(t, { loggedOut: true });
  await assert.rejects(tracker.detect(), TrackerUnavailable);
});

test("a missing gh binary is a fatal TrackerError, not retried as unavailable", async t => {
  const missing = githubTracker({ repo: "o/r", env: { PATH: process.env.PATH ?? "" }, bin: "/nonexistent/gh" });
  await assert.rejects(missing.detect(), e => e instanceof TrackerError && !(e instanceof TrackerUnavailable));
});

const issue = (number: number, labels: string[] = [], type: string | null = null, extra = {}) => ({
  id: number + 1000, number, title: "old", body: "body", state: "open" as const, labels, type,
  html_url: `https://github.com/o/r/issues/${number}`, ...extra,
});
const bodyOf = (call: { stdin: string }) => JSON.parse(call.stdin) as Record<string, unknown>;
const posts = (calls: { argv: string[] }[], suffix: string) => calls.filter(c => c.argv.includes("POST") && c.argv.includes(`repos/o/r/${suffix}`));
const related = (t: { after: (fn: () => void) => void }) => fixture(t, {
  labels: ["epic", "feature", "task", "bug"].map(k => label(`type:${k}`)),
  issues: [issue(1, ["type:epic"]), issue(2, ["type:feature"]), issue(3, ["type:task"]), issue(4, ["type:bug"]), issue(5, ["type:task"]), issue(7)],
  nextNumber: 8,
});

test("relations on an unlinked issue", async t => {
  const { tracker } = related(t);
  assert.deepEqual(await tracker.relations!("#3"), { parent: null, children: [], blockedBy: [], blocking: [] });
});

test("relations returns parent, children, blockedBy and blocking together", async t => {
  const { tracker } = fixture(t, {
    labels: ["epic", "feature", "task", "bug"].map(k => label(`type:${k}`)),
    issues: [
      issue(1, ["type:epic"], null, { title: "Epic", state: "closed" }),
      issue(2, ["type:feature"], null, { title: "Feature", parent: 1, blockedBy: [5] }),
      issue(3, ["type:task"], null, { title: "Child", parent: 2 }),
      issue(4, ["type:bug"], null, { title: "Blocked", blockedBy: [2] }),
      issue(5, ["type:task"], null, { title: "Blocker" }),
    ],
  });
  assert.deepEqual(await tracker.relations!("#2"), {
    parent: { ref: "#1", title: "Epic", state: "closed", kind: "epic" },
    children: [{ ref: "#3", title: "Child", state: "open", kind: "task" }],
    blockedBy: [{ ref: "#5", title: "Blocker", state: "open", kind: "task" }],
    blocking: [{ ref: "#4", title: "Blocked", state: "open", kind: "bug" }],
  });
});

test("link parent then relations, sends ids, and repeats as a no-op", async t => {
  const { tracker, fake } = related(t);
  await tracker.link!("#2", { parent: "#1" });
  assert.deepEqual((await tracker.relations!("#2")).parent, { ref: "#1", title: "old", state: "open", kind: "epic" });
  assert.equal((await tracker.relations!("#1")).children[0]?.ref, "#2");
  assert.deepEqual(bodyOf(posts(fake.calls(), "issues/1/sub_issues")[0]!), { sub_issue_id: 1002 });
  await tracker.link!("#2", { parent: "#1" });
  assert.equal(posts(fake.calls(), "issues/1/sub_issues").length, 1);
});

test("link sends ids", async t => {
  const { tracker, fake } = related(t);
  await tracker.link!("#2", { parent: "#1" });
  await tracker.link!("#3", { blockedBy: "#5" });
  assert.deepEqual(bodyOf(posts(fake.calls(), "issues/1/sub_issues")[0]!), { sub_issue_id: 1002 });
  assert.deepEqual(bodyOf(posts(fake.calls(), "issues/3/dependencies/blocked_by")[0]!), { issue_id: 1005 });
});

test("link rejects re-parenting and bad hierarchy", async t => {
  const { tracker } = related(t);
  await tracker.link!("#3", { parent: "#2" });
  await assert.rejects(tracker.link!("#3", { parent: "#1" }), e => e instanceof TrackerError && e.code === "invalid" && /already has parent #2; unlink it first/.test(e.message));
  await assert.rejects(tracker.link!("#1", { parent: "#2" }), e => e instanceof TrackerError && e.code === "hierarchy");
  await assert.rejects(tracker.link!("#3", { parent: "#4" }), e => e instanceof TrackerError && e.code === "hierarchy");
  await tracker.link!("#7", { parent: "#1" });
});

test("link rejects self across ref forms", async t => {
  const { tracker, fake } = related(t);
  await assert.rejects(tracker.link!("7", { parent: "#7" }), e => e instanceof TrackerError && e.code === "invalid");
  await assert.rejects(tracker.link!("#7", { blockedBy: "https://github.com/o/r/issues/7" }), e => e instanceof TrackerError && e.code === "invalid");
  assert.deepEqual(fake.calls(), []);
});

test("blocking, blocks sugar, ids, and no-op", async t => {
  const { tracker, fake } = related(t);
  await tracker.link!("#3", { blockedBy: "#5" });
  assert.equal((await tracker.relations!("#5")).blocking[0]?.ref, "#3");
  assert.deepEqual(bodyOf(posts(fake.calls(), "issues/3/dependencies/blocked_by")[0]!), { issue_id: 1005 });
  await tracker.link!("#3", { blockedBy: "#5" });
  await tracker.link!("#5", { blocks: "#3" });
  assert.equal(posts(fake.calls(), "issues/3/dependencies/blocked_by").length, 1);
});

test("link blocks sugar on a fresh fixture", async t => {
  const { tracker } = related(t);
  await tracker.link!("#5", { blocks: "#3" });
  assert.deepEqual((await tracker.relations!("#3")).blockedBy.map(i => i.ref), ["#5"]);
});

test("blocking cycles direct and transitive", async t => {
  const { tracker } = related(t);
  await tracker.link!("#3", { blockedBy: "#5" });
  await assert.rejects(tracker.link!("#5", { blockedBy: "#3" }), e => e instanceof TrackerError && e.code === "cycle");
  await tracker.link!("#5", { blockedBy: "#2" });
  await assert.rejects(tracker.link!("#2", { blockedBy: "#3" }), e => e instanceof TrackerError && e.code === "cycle");
});

test("unlink parent and blocks, including missing links", async t => {
  const { tracker } = related(t);
  await tracker.link!("#3", { parent: "#2" });
  await tracker.unlink!("#3", { parent: "#2" });
  assert.equal((await tracker.relations!("#3")).parent, null);
  await assert.rejects(tracker.unlink!("#3", { parent: "#2" }), e => e instanceof TrackerError && e.code === "not_found" && /is not a child of/.test(e.message));
  await tracker.link!("#5", { blocks: "#3" });
  await tracker.unlink!("#5", { blocks: "#3" });
  assert.deepEqual((await tracker.relations!("#3")).blockedBy, []);
  await assert.rejects(tracker.unlink!("#3", { blockedBy: "#5" }), e => e instanceof TrackerError && e.code === "not_found" && /is not blocked by/.test(e.message));
});

test("unlink {blocks}", async t => {
  const { tracker } = related(t);
  await tracker.link!("#5", { blocks: "#3" });
  await tracker.unlink!("#5", { blocks: "#3" });
  assert.deepEqual((await tracker.relations!("#3")).blockedBy, []);
});

test("unlink blockedBy", async t => {
  const { tracker } = related(t);
  await tracker.link!("#3", { blockedBy: "#5" });
  await tracker.unlink!("#3", { blockedBy: "#5" });
  assert.deepEqual((await tracker.relations!("#3")).blockedBy, []);
});

test("limit, PR rejection, and relationship capabilities", async t => {
  const { tracker, fake } = related(t);
  assert.equal(tracker.capabilities.has("parent"), true);
  assert.equal(tracker.capabilities.has("blocking"), true);
  await tracker.detect();
  assert.equal(tracker.capabilities.has("parent"), true);
  assert.equal(tracker.capabilities.has("blocking"), true);
  fake.set({ linkLimitOnce: true });
  await assert.rejects(tracker.link!("#3", { parent: "#2" }), e => e instanceof TrackerError && e.code === "limit");
  fake.set({ issues: [...fake.state().issues, issue(8, [], null, { pull_request: true })] });
  await assert.rejects(tracker.link!("#8", { parent: "#2" }), e => e instanceof TrackerError && e.code === "not_found");
  await assert.rejects(tracker.link!("#3", { blockedBy: "#8" }), e => e instanceof TrackerError && e.code === "not_found");
});

test("create with parent and blocker", async t => {
  const { tracker } = related(t);
  const created = await tracker.create({ kind: "task", title: "T", body: "B", parent: "#2", blockedBy: ["#5"] });
  const relations = await tracker.relations!(created.ref);
  assert.equal(relations.parent?.ref, "#2");
  assert.deepEqual(relations.blockedBy.map(i => i.ref), ["#5"]);
});

test("create checks missing parent and hierarchy before POST", async t => {
  const { tracker, fake } = related(t);
  await assert.rejects(tracker.create({ kind: "task", title: "T", body: "B", parent: "#99" }), e => e instanceof TrackerError && e.code === "not_found");
  await assert.rejects(tracker.create({ kind: "epic", title: "T", body: "B", parent: "#2" }), e => e instanceof TrackerError && e.code === "hierarchy");
  assert.equal(posts(fake.calls(), "issues").length, 0);
});

test("create checks missing blocker before POST", async t => {
  const { tracker, fake } = related(t);
  await assert.rejects(tracker.create({ kind: "task", title: "T", body: "B", blockedBy: ["#99"] }),
    e => e instanceof TrackerError && e.code === "not_found");
  assert.equal(posts(fake.calls(), "issues").length, 0);
});

test("create dedups blockers", async t => {
  const { tracker, fake } = related(t);
  const created = await tracker.create({ kind: "task", title: "T", body: "B", blockedBy: ["#5", "5"] });
  assert.equal(posts(fake.calls(), `issues/${created.ref.slice(1)}/dependencies/blocked_by`).length, 1);
});

test("create reports link failure after issue exists", async t => {
  const { tracker, fake } = related(t);
  fake.set({ linkLimitOnce: true });
  await assert.rejects(tracker.create({ kind: "task", title: "T", body: "B", parent: "#2" }), e =>
    e instanceof TrackerError && e.code === "limit" && /^created #\d+, but linking failed: .*; run maestro issue link$/.test(e.message));
  assert.ok(fake.state().issues.some(i => i.number === 8));
});

test("create with a type kind", async t => {
  const { tracker, fake } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Bug", isEnabled: true }] });
  const ticket = await tracker.create({ kind: "bug", title: "T", body: "B" });
  const input = bodyOf(posts(fake.calls(), "issues")[0] as { stdin: string });
  assert.equal(input.type, "Bug"); assert.deepEqual(input.labels, []); assert.equal(ticket.kind, "bug"); assert.equal(ticket.ref, "#1");
});

test("create with a label kind", async t => {
  const { tracker, fake } = fixture(t); await tracker.setup();
  const ticket = await tracker.create({ kind: "task", title: "T", body: "B" });
  assert.deepEqual(bodyOf(posts(fake.calls(), "issues")[0] as { stdin: string }).labels, ["type:task"]);
  assert.equal(ticket.kind, "task");
});

test("create with a missing kind", async t => {
  const { tracker, fake } = fixture(t);
  await assert.rejects(tracker.create({ kind: "epic", title: "T", body: "B" }), e => e instanceof TrackerError && e.code === "kind_missing" && /maestro issue setup/.test(e.message));
  assert.equal(posts(fake.calls(), "issues").length, 0);
});

test("create a bug with severity", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug")] });
  const ticket = await tracker.create({ kind: "bug", title: "T", body: "B", severity: 1 });
  assert.equal(ticket.severity, 1);
  assert.ok(fake.state().labels.some(l => l.name === "severity:1"));
  assert.deepEqual(bodyOf(posts(fake.calls(), "issues")[0] as { stdin: string }).labels, ["bug", "severity:1"]);
});

test("create severity on a non-bug", async t => {
  const { tracker } = fixture(t, { labels: [label("type:task")] });
  await assert.rejects(tracker.create({ kind: "task", title: "T", body: "B", severity: 1 }), e => e instanceof TrackerError && e.code === "severity_not_bug");
});

test("create a bug with priority", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug")] });
  const ticket = await tracker.create({ kind: "bug", title: "T", body: "B", priority: 2 });
  assert.equal(ticket.priority, 2);
  assert.deepEqual(bodyOf(posts(fake.calls(), "issues")[0] as { stdin: string }).labels, ["bug", "priority:2"]);
});

test("create validates priority kind and P0 security before writes", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug"), label("type:task")] });
  await assert.rejects(tracker.create({ kind: "task", title: "T", body: "B", priority: 2 }), e => e instanceof TrackerError && e.code === "priority_kind");
  await assert.rejects(tracker.create({ kind: "bug", title: "T", body: "B", priority: 0 }), e => e instanceof TrackerError && e.code === "p0_not_security");
  assert.equal(posts(fake.calls(), "issues").length, 0);
  assert.equal(posts(fake.calls(), "labels").length, 0);
  assert.equal((await tracker.create({ kind: "bug", title: "T", body: "B", priority: 0, labels: ["security"] })).priority, 0);
});

test("create rejects a security bug below P0 before writes", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug")] });
  await assert.rejects(tracker.create({ kind: "bug", title: "T", body: "B", labels: ["SeCuRiTy"], priority: 1 }),
    e => e instanceof TrackerError && e.code === "security_not_p0" && e.message === "security bugs are always P0");
  assert.equal(fake.calls().filter(c => c.argv.includes("POST") || c.argv.includes("PATCH") || c.argv.includes("DELETE")).length, 0);
  assert.equal((await tracker.create({ kind: "bug", title: "T", body: "B", labels: ["security"] })).priority, null);
});

test("create rejects priority labels supplied directly before writes", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("type:task")] });
  await assert.rejects(tracker.create({ kind: "task", title: "T", body: "B", labels: ["Priority:2"] }),
    e => e instanceof TrackerError && e.code === "invalid" && e.message === "set priority with the priority field, not a priority:* label");
  assert.equal(fake.calls().filter(c => c.argv.includes("POST") || c.argv.includes("PATCH") || c.argv.includes("DELETE")).length, 0);
});

test("create with a dropped type and a fallback label", async t => {
  const { tracker, fake } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Bug", isEnabled: true }], labels: [label("bug")], dropType: true });
  const ticket = await tracker.create({ kind: "bug", title: "T", body: "B" });
  assert.equal(ticket.kind, "bug"); assert.deepEqual(fake.state().issues[0]?.labels, ["bug"]);
});

test("create with a dropped type and no fallback", async t => {
  const { tracker } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Bug", isEnabled: true }], dropType: true });
  await assert.rejects(tracker.create({ kind: "bug", title: "T", body: "B" }), e => e instanceof TrackerError && e.code === "type_dropped" && /#1/.test(e.message));
});

test("create preserves hostile text", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug")] });
  const title = 'a "b" `c` $(d) ü', body = "x\n'y'\\z";
  const created = await tracker.create({ kind: "bug", title, body });
  const input = posts(fake.calls(), "issues")[0] as { argv: string[]; stdin: string };
  assert.deepEqual(input.argv.slice(-2), ["--input", "-"]);
  assert.equal(bodyOf(input).title, title); assert.equal(bodyOf(input).body, body);
  const fetched = await tracker.get(created.ref);
  assert.equal(fetched.title, title); assert.equal(fetched.body, body);
});

test("get ref forms", async t => {
  const { tracker } = fixture(t, { issues: [issue(3)] });
  for (const ref of ["#3", "3", "https://github.com/o/r/issues/3"]) assert.equal((await tracker.get(ref)).ref, "#3");
  for (const ref of ["https://github.com/x/y/issues/3", "abc", "#0"]) await assert.rejects(tracker.get(ref), e => e instanceof TrackerError && e.code === "bad_ref");
});

test("get a pull request", async t => {
  const { tracker } = fixture(t, { issues: [issue(3, [], null, { pull_request: true })] });
  await assert.rejects(tracker.get("#3"), e => e instanceof TrackerError && e.code === "not_found");
});

test("update title body state in one PATCH and returns fresh ticket", async t => {
  const { tracker, fake } = fixture(t, { issues: [issue(3)] });
  const ticket = await tracker.update("#3", { title: "new", body: "new body", state: "closed" });
  const patches = fake.calls().filter(c => c.argv.includes("PATCH"));
  assert.equal(patches.length, 1); assert.deepEqual(bodyOf(patches[0]!), { title: "new", body: "new body", state: "closed" });
  assert.equal(ticket.title, "new"); assert.equal(ticket.body, "new body"); assert.equal(ticket.state, "closed");
});

test("update kind swaps labels", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("type:task"), label("type:feature")], issues: [issue(3, ["type:task"])] });
  const ticket = await tracker.update("#3", { kind: "feature" });
  assert.equal(ticket.kind, "feature"); assert.deepEqual(fake.state().issues[0]?.labels, ["type:feature"]);
});

test("update kind PATCHes native type", async t => {
  const { tracker, fake } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Task", isEnabled: true }, { name: "Bug", isEnabled: true }], issues: [issue(3, [], "Task")] });
  assert.equal((await tracker.update("#3", { kind: "bug" })).kind, "bug");
  assert.equal(bodyOf(fake.calls().find(c => c.argv.includes("PATCH"))!).type, "Bug");
});

test("update from a kind label to a native type removes the prior kind label", async t => {
  const { tracker, fake } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Bug", isEnabled: true }], labels: [label("Type:Task")], issues: [issue(3, ["Type:Task", "priority:high"])] });
  const ticket = await tracker.update("#3", { kind: "bug" });
  assert.equal(ticket.kind, "bug");
  assert.deepEqual(ticket.labels, ["priority:high"]);
  assert.equal(fake.state().issues[0]?.type, "Bug");
  assert.ok(fake.calls().some(c => c.argv.includes("DELETE") && c.argv.includes("repos/o/r/issues/3/labels/Type%3ATask")));
});

test("update from native type to label clears the type", async t => {
  const { tracker, fake } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Task", isEnabled: true }], labels: [label("Type:Feature")], issues: [issue(3, [], "Task")] });
  const ticket = await tracker.update("#3", { kind: "feature" });
  assert.equal(ticket.kind, "feature");
  assert.equal(fake.state().issues[0]?.type, null);
  assert.equal(bodyOf(fake.calls().find(c => c.argv.includes("PATCH"))!).type, null);
  assert.deepEqual(ticket.labels, ["Type:Feature"]);
});

test("update uses a label when GitHub drops the native type", async t => {
  const { tracker, fake } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Task", isEnabled: true }, { name: "Bug", isEnabled: true }], labels: [label("Type:Bug")], issues: [issue(3, [], "Task")], dropType: true });
  const ticket = await tracker.update("#3", { kind: "bug" });
  assert.equal(ticket.kind, "bug");
  assert.equal(fake.state().issues[0]?.type, null);
  assert.deepEqual(ticket.labels, ["Type:Bug"]);
});

test("update keeps an existing dropped-type fallback while removing prior kind labels", async t => {
  const { tracker, fake } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Bug", isEnabled: true }], labels: [label("Type:Bug")], issues: [issue(3, ["type:task", "Type:Bug"])], dropType: true });
  const ticket = await tracker.update("#3", { kind: "bug" });
  assert.equal(ticket.kind, "bug");
  assert.deepEqual(ticket.labels, ["Type:Bug"]);
  assert.ok(fake.calls().some(c => c.argv.includes("DELETE") && c.argv.includes("repos/o/r/issues/3/labels/type%3Atask")));
  assert.ok(!fake.calls().some(c => c.argv.includes("DELETE") && c.argv.includes("repos/o/r/issues/3/labels/Type%3ABug")));
});

test("update refreshes labels after a dropped type", async t => {
  const { tracker, fake } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Bug", isEnabled: true }], issues: [issue(3)], dropType: true });
  await tracker.detect();
  const initialLabelReads = fake.calls().filter(c => c.argv.includes("repos/o/r/labels?per_page=100")).length;
  fake.set({ labels: [label("Bug")] });
  const ticket = await tracker.update("#3", { kind: "bug" });
  assert.equal(ticket.kind, "bug");
  assert.deepEqual(ticket.labels, ["Bug"]);
  const calls = fake.calls();
  assert.equal(calls.filter(c => c.argv.includes("repos/o/r/labels?per_page=100")).length, initialLabelReads + 1);
  const patchIndex = calls.findIndex(c => c.argv.includes("PATCH"));
  const refreshIndex = calls.findIndex((c, i) => i > patchIndex && c.argv.includes("repos/o/r/labels?per_page=100"));
  const fallbackIndex = calls.findIndex((c, i) => i > refreshIndex && c.argv.includes("POST") && c.argv.includes("repos/o/r/issues/3/labels"));
  assert.ok(patchIndex >= 0 && refreshIndex > patchIndex && fallbackIndex > refreshIndex);
});

test("update reports an issue when a dropped type has no fallback", async t => {
  const { tracker } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Bug", isEnabled: true }], issues: [issue(3)], dropType: true });
  await assert.rejects(tracker.update("#3", { kind: "bug" }), e => e instanceof TrackerError && e.code === "type_dropped" && /#3/.test(e.message));
});

test("update severity replaces or removes labels through empty DELETE output", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug")], issues: [issue(3, ["bug", "severity:2"])] });
  assert.equal((await tracker.update("#3", { severity: 0 })).severity, 0);
  assert.deepEqual(fake.state().issues[0]?.labels, ["bug", "severity:0"]);
  assert.equal((await tracker.update("#3", { severity: null })).severity, null);
  assert.deepEqual(fake.state().issues[0]?.labels, ["bug"]);
});

test("update swaps mixed-case priority labels and removes all priority labels", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug")], issues: [issue(3, ["bug", "Priority:1", "priority:2"])] });
  assert.equal((await tracker.update("#3", { priority: 3 })).priority, 3);
  assert.deepEqual(fake.state().issues[0]?.labels, ["bug", "priority:3"]);
  assert.equal((await tracker.update("#3", { priority: null })).priority, null);
  assert.deepEqual(fake.state().issues[0]?.labels, ["bug"]);
});

test("update validates resulting priority, kind, and security before writes", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug"), label("type:task")], issues: [issue(3, ["bug", "priority:0", "security"]), issue(4, ["bug", "priority:1"])] });
  await assert.rejects(tracker.update("#3", { removeLabels: ["security"], title: "changed" }), e => e instanceof TrackerError && e.code === "p0_not_security");
  await assert.rejects(tracker.update("#4", { kind: "task", title: "changed" }), e => e instanceof TrackerError && e.code === "priority_kind");
  assert.equal(fake.calls().filter(c => c.argv.includes("PATCH") || c.argv.includes("DELETE") || c.argv.includes("POST") && c.argv.some(a => a.includes("/issues/3/labels"))).length, 0);
  assert.equal((await tracker.update("#4", { kind: "task", priority: null })).priority, null);
});

test("update can add security and P0 together", async t => {
  const { tracker } = fixture(t, { labels: [label("bug")], issues: [issue(3, ["bug", "priority:1"])] });
  const ticket = await tracker.update("#3", { addLabels: ["security"], priority: 0 });
  assert.equal(ticket.priority, 0);
  assert.ok(ticket.labels.includes("security"));
});

test("update rejects resulting security bugs below P0 before writes", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug")], issues: [issue(3, ["bug", "priority:0", "SeCuRiTy"]), issue(4, ["bug", "priority:2"])] });
  await assert.rejects(tracker.update("#3", { priority: 2 }), e => e instanceof TrackerError && e.code === "security_not_p0");
  await assert.rejects(tracker.update("#4", { addLabels: ["security"] }), e => e instanceof TrackerError && e.code === "security_not_p0");
  assert.equal(fake.calls().filter(c => c.argv.includes("POST") || c.argv.includes("PATCH") || c.argv.includes("DELETE")).length, 0);
  assert.equal((await tracker.update("#4", { addLabels: ["security"], priority: 0 })).priority, 0);
  assert.equal((await tracker.update("#3", { priority: null })).priority, null);
});

test("update rejects priority labels supplied directly before writes", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug")], issues: [issue(3, ["bug"])] });
  await assert.rejects(tracker.update("#3", { addLabels: ["Priority:0"], title: "changed" }),
    e => e instanceof TrackerError && e.code === "invalid" && e.message === "set priority with the priority field, not a priority:* label");
  assert.equal(fake.calls().filter(c => c.argv.includes("POST") || c.argv.includes("PATCH") || c.argv.includes("DELETE")).length, 0);
  assert.deepEqual(fake.state().issues[0]?.labels, ["bug"]);
});

test("update can remove a priority label while changing kind", async t => {
  const { tracker } = fixture(t, { labels: [label("bug"), label("type:task")], issues: [issue(3, ["bug", "priority:1"])] });
  const ticket = await tracker.update("#3", { kind: "task", removeLabels: ["Priority:1"] });
  assert.equal(ticket.kind, "task");
  assert.equal(ticket.priority, null);
});

test("update addLabels and removeLabels", async t => {
  const { tracker, fake } = fixture(t, { issues: [issue(3, ["old"])] });
  const ticket = await tracker.update("#3", { addLabels: ["new"], removeLabels: ["old"] });
  assert.deepEqual(ticket.labels, ["new"]); assert.deepEqual(fake.state().issues[0]?.labels, ["new"]);
});

test("update ignores absent labels and deletes using the issue's label case", async t => {
  const { tracker, fake } = fixture(t, { issues: [issue(3, ["MixedCase"])] });
  const ticket = await tracker.update("#3", { removeLabels: ["mixedcase", "missing"] });
  assert.deepEqual(ticket.labels, []);
  const deletes = fake.calls().filter(c => c.argv.includes("DELETE"));
  assert.deepEqual(deletes.map(c => c.argv.find(a => a.includes("/labels/"))), ["repos/o/r/issues/3/labels/MixedCase"]);
});

test("create refreshes labels after a dropped type", async t => {
  const { tracker, fake } = fixture(t, { owner: "Organization", issueTypes: [{ name: "Bug", isEnabled: true }], dropType: true });
  await tracker.detect();
  fake.set({ labels: [label("Type:Bug")] });
  const ticket = await tracker.create({ kind: "bug", title: "T", body: "B" });
  assert.equal(ticket.kind, "bug");
  assert.deepEqual(ticket.labels, ["Type:Bug"]);
});

test("update severity follows the effective kind", async t => {
  const { tracker } = fixture(t, { labels: [label("bug")], issues: [issue(3)] });
  await assert.rejects(tracker.update("#3", { severity: 1 }), e => e instanceof TrackerError && e.code === "severity_not_bug");
  const ticket = await tracker.update("#3", { kind: "bug", severity: 1 });
  assert.equal(ticket.kind, "bug"); assert.equal(ticket.severity, 1);
});

test("search query and limits", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("type:bug")] });
  await tracker.search({ text: "login fails" });
  assert.equal(fake.state().lastSearch, "login fails repo:o/r is:issue state:open");
  assert.equal(fake.calls().at(-1)?.argv.find(a => a === "per_page=10"), "per_page=10");
  await tracker.search({ text: "", state: "all", kind: "bug", limit: 100 });
  assert.equal(fake.state().lastSearch, 'repo:o/r is:issue label:"type:bug"');
  assert.equal(fake.calls().at(-1)?.argv.find(a => a === "per_page=50"), "per_page=50");
  const org = fixture(t, { owner: "Organization", issueTypes: [{ name: "Bug", isEnabled: true }] });
  await org.tracker.search({ text: "", kind: "bug" });
  assert.match(org.fake.state().lastSearch ?? "", /type:"Bug"/);
});

test("search strips scope qualifiers", async t => {
  const { tracker, fake } = fixture(t);
  await tracker.search({ text: "repo:x/y org:z user:u crash" });
  assert.ok(fake.state().lastSearch?.startsWith("crash repo:o/r"));
});

test("rate limited search", async t => {
  const { tracker, fake } = fixture(t); await tracker.detect(); fake.set({ rateLimitOnce: true });
  await assert.rejects(tracker.search({ text: "crash" }), e => e instanceof TrackerError && e.code === "rate_limited");
});
