import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeGh } from "./fake-gh.ts";

function fixture(t: Parameters<typeof test>[1] extends (t: infer T) => unknown ? T : never) {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return fakeGh(dir);
}
function run(bin: string, args: string[], input?: unknown) {
  return spawnSync(bin, ["api", ...args], { encoding: "utf8", input: input === undefined ? undefined : JSON.stringify(input) });
}

test("fake gh routes GraphQL, labels, issues, issue labels, and search", t => {
  const gh = fixture(t);
  gh.set({ owner: "Organization", issueTypes: [{ name: "Bug", isEnabled: true }] });
  const graph = run(gh.bin, ["graphql", "-f", "query=query($o:String!){repository(owner:$o){owner{__typename} issueTypes{nodes{name isEnabled}}}}", "-F", "owner=o", "-F", "name=r"]);
  assert.equal(JSON.parse(graph.stdout).data.repository.owner.__typename, "Organization");
  assert.equal(JSON.parse(graph.stdout).data.repository.issueTypes.nodes[0].name, "Bug");
  assert.deepEqual(JSON.parse(run(gh.bin, ["--paginate", "--slurp", "repos/o/r/labels?per_page=100"]).stdout), [[]]);
  assert.equal(run(gh.bin, ["--method", "POST", "repos/o/r/labels", "--input", "-"], { name: "Bug", color: "123456", description: "A bug" }).status, 0);
  const duplicate = run(gh.bin, ["--method", "POST", "repos/o/r/labels", "--input", "-"], { name: "bug", color: "123456", description: "A bug" });
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /HTTP 422/);
  assert.equal(JSON.parse(duplicate.stdout).errors[0].code, "already_exists");
  const issue = JSON.parse(run(gh.bin, ["--method", "POST", "repos/o/r/issues", "--input", "-"], { title: "hello world", body: "body", labels: ["Bug"], type: "Bug" }).stdout);
  assert.equal(issue.number, 1);
  assert.deepEqual(issue.labels, [{ name: "Bug" }]);
  assert.equal(JSON.parse(run(gh.bin, ["repos/o/r/issues/1"]).stdout).type.name, "Bug");
  assert.equal(JSON.parse(run(gh.bin, ["--method", "PATCH", "repos/o/r/issues/1", "--input", "-"], { title: "updated", state: "closed" }).stdout).title, "updated");
  assert.equal(run(gh.bin, ["--method", "POST", "repos/o/r/issues/1/labels", "--input", "-"], { labels: ["severity:1"] }).status, 0);
  assert.equal(run(gh.bin, ["--method", "DELETE", "repos/o/r/issues/1/labels/severity%3A1"]).stdout, "");
  const found = JSON.parse(run(gh.bin, ["--method", "GET", "search/issues", "-f", "q=updated repo:o/r is:issue state:closed label:\"Bug\" type:\"Bug\"", "-F", "per_page=10"]).stdout);
  assert.equal(found.items.length, 1);
  assert.equal(gh.state().lastSearch?.includes("state:closed"), true);
  assert.equal(run(gh.bin, ["repos/o/r/unknown"]).status, 1);
  assert.match(run(gh.bin, ["repos/o/r/unknown"]).stderr, /HTTP 404/);
  assert.equal(gh.calls()[0]?.argv[0], "api");
  assert.equal(JSON.parse(gh.calls().find(c => c.stdin.includes('"title":"hello world"'))!.stdin).body, "body");
});

test("fake gh auth and one-shot rate limit", t => {
  const gh = fixture(t);
  gh.set({ rateLimitOnce: true });
  assert.match(run(gh.bin, ["repos/o/r/issues/1"]).stderr, /rate limit/i);
  assert.equal(gh.state().rateLimitOnce, false);
  assert.match(run(gh.bin, ["repos/o/r/issues/1"]).stderr, /HTTP 404/);
  gh.set({ loggedOut: true });
  const auth = run(gh.bin, ["repos/o/r/issues/1"]);
  assert.equal(auth.status, 4);
  assert.match(auth.stderr, /gh auth login/);
});

test("failOnce fails exactly one matching call", t => {
  const gh = fixture(t);
  gh.set({ failOnce: { path: "repos/o/r/pulls", stderr: "gh: injected failure", exit: 7 } });
  const first = run(gh.bin, ["repos/o/r/pulls?head=o:feat&state=open"]);
  assert.equal(first.status, 7);
  assert.match(first.stderr, /injected failure/);
  const second = run(gh.bin, ["repos/o/r/pulls?head=o:feat&state=open"]);
  assert.equal(second.status, 0);
  assert.deepEqual(JSON.parse(second.stdout), []);
});
