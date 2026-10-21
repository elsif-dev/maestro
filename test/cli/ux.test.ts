import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { commitInit, makeProject, type Project } from "../helpers/project.ts";
import { pending } from "../../src/ux/feedback.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { AnnotationInput, enqueue } from "../../src/ux/annotations.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");
const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "mcp-entry.ts");

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

type Out = { code: number | null; stdout: string; stderr: string; json: any };

function maestro(p: Project, args: string[], o: { env?: Record<string, string>; cwd?: string } = {}): Promise<Out> {
  return new Promise((resolve, reject) => {
    const env = { ...p.ctx().env, ...o.env };
    const c = spawn(process.execPath, [MAIN, ...args], { cwd: o.cwd ?? p.root, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.on("error", reject);
    c.on("close", (code) => {
      let json: any;
      try {
        json = JSON.parse(stdout);
      } catch {
        json = undefined;
      }
      resolve({ code, stdout, stderr, json });
    });
    c.stdin.end();
  });
}

test("ux annotations from a linked worktree reads the main checkout store", async () => {
  const p = makeProject();
  p.store.close();
  rmSync(join(p.root, ".maestro", "maestro.db"), { force: true });
  commitInit(p.root);
  const store = openStore(join(p.root, ".maestro", "maestro.db"));
  const worktree = join(mkdtempSync(join(tmpdir(), "maestro-ux-worktree-")), "linked");
  roots.push(dirname(worktree));
  execFileSync("git", ["-C", p.root, "worktree", "add", "--detach", worktree, "HEAD"]);
  const checkout = realpathSync(worktree);
  assert.equal(existsSync(join(worktree, ".maestro", "maestro.db")), false, "fixture starts without a worktree database");
  enqueue({
    store,
    root: p.root,
    checkout,
    now: Date.now(),
    input: {
      client_id: "linked-worktree-test",
      slug: "widget-picker",
      kind: "element",
      url: "/settings",
      title: "Settings",
      viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
      target: { selector: "#save", snippet: "Save", box: { x: 0, y: 0, w: 10, h: 10 } },
      text: "The button is misplaced",
    },
  });

  const out = await maestro(p, ["ux", "annotations", "--json"], { cwd: worktree });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.json.annotations.length, 1);
  assert.equal(out.json.annotations[0].text.includes("The button is misplaced"), true);
  assert.equal(existsSync(join(worktree, ".maestro", "maestro.db")), false);
});

type Msg = { id?: number; method?: string; result?: any; error?: any; params?: any };

/** A minimal MCP client for a single request/response pair, used only to compare shapes with the CLI. */
class Client {
  child: ChildProcessWithoutNullStreams;
  private pending = new Map<number, (m: Msg) => void>();
  private nextId = 1;
  constructor(p: Project) {
    this.child = spawn(process.execPath, [ENTRY, p.root], {
      cwd: p.root,
      env: { ...process.env, MCP_TEST_ENV: JSON.stringify(p.ctx().env) },
    });
    let buf = "";
    this.child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line) as Msg;
        if (m.id !== undefined && this.pending.has(m.id)) this.pending.get(m.id)!(m);
      }
    });
  }
  request(method: string, params: unknown): Promise<Msg> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async init(): Promise<void> {
    const r = await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.ok(r.result, JSON.stringify(r));
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }
  async call(name: string, args: unknown): Promise<any> {
    const r = await this.request("tools/call", { name, arguments: args });
    assert.ok(r.result, JSON.stringify(r));
    return r.result;
  }
  close(): Promise<void> {
    return new Promise((resolve) => {
      this.child.once("exit", () => resolve());
      this.child.stdin.end();
    });
  }
}

test("ux init, snapshot and versions round-trip as JSON", async () => {
  const p = makeProject();
  commitInit(p.root);
  const initOut = await maestro(p, ["ux", "init", "widget-picker", "--json"]);
  assert.equal(initOut.code, 0, initOut.stderr);
  assert.equal(initOut.json.created, true);
  const again = await maestro(p, ["ux", "init", "widget-picker", "--json"]);
  assert.equal(again.json.created, false);

  writeFileSync(join(initOut.json.dir, "mockups", "a.html"), "<html></html>");
  const snap = await maestro(p, ["ux", "snapshot", "widget-picker", "--summary", "first pass", "--json"]);
  assert.equal(snap.code, 0, snap.stderr);
  assert.equal(snap.json.round, 0);
  assert.equal(snap.json.summary, "first pass");

  const versions = await maestro(p, ["ux", "versions", "widget-picker", "--json"]);
  assert.equal(versions.code, 0, versions.stderr);
  assert.equal(versions.json.rounds.length, 1);
  assert.equal(versions.json.rounds[0].round, 0);
});

test("snapshot without --feedback-through carries the cursor forward instead of consuming pending feedback", async () => {
  const p = makeProject();
  commitInit(p.root);
  const initOut = await maestro(p, ["ux", "init", "nav-redo", "--json"]);
  writeFileSync(join(initOut.json.dir, "feedback.jsonl"), `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", page: "a", text: "move button" })}\n`);

  const snap = await maestro(p, ["ux", "snapshot", "nav-redo", "--summary", "v0", "--json"]);
  assert.equal(snap.code, 0, snap.stderr);
  assert.equal(snap.json.feedback_through, null);

  const result = pending(p.root, "nav-redo");
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0]?.text, "move button");
});

test("snapshot with an explicit --feedback-through set to the batch's greatest `at` consumes every pending line", async () => {
  const p = makeProject();
  commitInit(p.root);
  const initOut = await maestro(p, ["ux", "init", "out-of-order", "--json"]);
  // Lines appended out of chronological order: the last line in the file is
  // not the newest `at`. The controller computes the batch's greatest `at`
  // itself and passes it as --feedback-through.
  writeFileSync(
    join(initOut.json.dir, "feedback.jsonl"),
    [
      { at: "2026-01-01T00:00:02.000Z", page: "a", text: "later, written first" },
      { at: "2026-01-01T00:00:00.000Z", page: "a", text: "earliest" },
      { at: "2026-01-01T00:00:01.000Z", page: "a", text: "written last" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );

  const snap = await maestro(p, ["ux", "snapshot", "out-of-order", "--summary", "v0", "--feedback-through", "2026-01-01T00:00:02.000Z", "--json"]);
  assert.equal(snap.code, 0, snap.stderr);
  assert.equal(snap.json.feedback_through, "2026-01-01T00:00:02.000Z");

  const result = pending(p.root, "out-of-order");
  assert.deepEqual(result.entries, []);
});

test("snapshot's --feedback-through wins over the pending default, leaving newer entries pending", async () => {
  const p = makeProject();
  commitInit(p.root);
  const initOut = await maestro(p, ["ux", "init", "explicit-through", "--json"]);
  writeFileSync(
    join(initOut.json.dir, "feedback.jsonl"),
    [
      { at: "2026-01-01T00:00:00.000Z", page: "a", text: "earlier" },
      { at: "2026-01-01T00:00:05.000Z", page: "a", text: "arrived mid-round" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );

  const snap = await maestro(p, ["ux", "snapshot", "explicit-through", "--summary", "v0", "--feedback-through", "2026-01-01T00:00:00.000Z", "--json"]);
  assert.equal(snap.code, 0, snap.stderr);
  assert.equal(snap.json.feedback_through, "2026-01-01T00:00:00.000Z");

  const result = pending(p.root, "explicit-through");
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].text, "arrived mid-round");
});

test("a chat-only round (no feedback_through) does not replay feedback already consumed in an earlier round", async () => {
  const p = makeProject();
  commitInit(p.root);
  const initOut = await maestro(p, ["ux", "init", "chat-only-round", "--json"]);
  writeFileSync(join(initOut.json.dir, "feedback.jsonl"), `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", page: "a", text: "move button" })}\n`);

  // Round 1 has box feedback: the controller computes the batch's greatest `at` and passes it.
  const round1 = await maestro(p, ["ux", "snapshot", "chat-only-round", "--summary", "v0", "--feedback-through", "2026-01-01T00:00:00.000Z", "--json"]);
  assert.equal(round1.code, 0, round1.stderr);
  assert.equal(round1.json.feedback_through, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(pending(p.root, "chat-only-round").entries, []);

  // Round 2 is chat-only: the controller calls snapshot with no --feedback-through.
  const round2 = await maestro(p, ["ux", "snapshot", "chat-only-round", "--summary", "v1 (chat feedback only)", "--json"]);
  assert.equal(round2.code, 0, round2.stderr);
  assert.equal(round2.json.feedback_through, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(pending(p.root, "chat-only-round").entries, []);
});

test("ux wait times out and still exits 0", async () => {
  const p = makeProject();
  commitInit(p.root);
  await maestro(p, ["ux", "init", "timeout-check", "--json"]);
  const out = await maestro(p, ["ux", "wait", "timeout-check", "--timeout", "0.1", "--json"]);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.json.timedOut, true);
  assert.deepEqual(out.json.entries, []);
});

test("ux revert to an unknown version exits 1", async () => {
  const p = makeProject();
  commitInit(p.root);
  await maestro(p, ["ux", "init", "revert-test", "--json"]);
  const out = await maestro(p, ["ux", "revert", "revert-test", "9", "--json"]);
  assert.equal(out.code, 1);
  assert.match(out.stderr, /no version v9/);
});

test("ux snapshot without --summary is a usage error", async () => {
  const p = makeProject();
  commitInit(p.root);
  await maestro(p, ["ux", "init", "no-summary", "--json"]);
  const out = await maestro(p, ["ux", "snapshot", "no-summary"]);
  assert.equal(out.code, 2);
  assert.match(out.stderr, /--summary/);
});

test("ux check reports findings for a fresh review and exits 1", async () => {
  const p = makeProject();
  commitInit(p.root);
  await maestro(p, ["ux", "init", "check-test", "--json"]);
  const out = await maestro(p, ["ux", "check", "check-test"]);
  assert.equal(out.code, 1);
  assert.match(out.stdout, /check-test[/\\]ux\.md:\d+: /);
});

test("ux check --json wraps findings in {findings} and still exits 1", async () => {
  const p = makeProject();
  commitInit(p.root);
  await maestro(p, ["ux", "init", "check-test-json", "--json"]);
  const out = await maestro(p, ["ux", "check", "check-test-json", "--json"]);
  assert.equal(out.code, 1);
  assert.ok(Array.isArray(out.json.findings), JSON.stringify(out.json));
  assert.ok(out.json.findings.length > 0);
});

test("CLI --json and MCP structuredContent agree on shape for versions and check", async () => {
  const p = makeProject();
  commitInit(p.root);
  await maestro(p, ["ux", "init", "shape-check", "--json"]);
  writeFileSync(join(p.root, ".maestro", "docs", "ux", "shape-check", "mockups", "a.html"), "<html></html>");
  await maestro(p, ["ux", "snapshot", "shape-check", "--summary", "v0", "--json"]);

  const cliVersions = await maestro(p, ["ux", "versions", "shape-check", "--json"]);
  const cliCheck = await maestro(p, ["ux", "check", "shape-check", "--json"]);

  const c = new Client(p);
  try {
    await c.init();
    const mcpVersions = await c.call("ux_versions", { slug: "shape-check" });
    const mcpCheck = await c.call("ux_check", { slug: "shape-check" });
    assert.deepEqual(cliVersions.json, mcpVersions.structuredContent);
    assert.deepEqual(cliCheck.json, mcpCheck.structuredContent);
  } finally {
    await c.close();
  }
});

test("ux commands outside a git repository fail cleanly", async () => {
  const bare = mkdtempSync(join(tmpdir(), "maestro-ux-nogit-"));
  roots.push(bare);
  const out = await new Promise<Out>((resolve, reject) => {
    const c = spawn(process.execPath, [MAIN, "ux", "init", "whatever", "--json"], { cwd: bare, env: process.env as Record<string, string>, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.on("error", reject);
    c.on("close", (code) => resolve({ code, stdout, stderr, json: undefined }));
    c.stdin.end();
  });
  assert.equal(out.code, 1);
  assert.equal(out.stdout, "");
  assert.equal(out.stderr, "maestro ux: not in a git repository\n");
  assert.doesNotMatch(out.stderr, /\bat\s+\S+:\d+/);
});

test("ux settle commits ux.md and mockups once the review is complete", async () => {
  const p = makeProject();
  commitInit(p.root);
  const initOut = await maestro(p, ["ux", "init", "settle-test", "--json"]);
  const dir = initOut.json.dir;
  writeFileSync(join(dir, "mockups", "a.html"), "<html></html>");
  const uxMd = readFileSync(join(dir, "ux.md"), "utf8")
    .replace("## Screens and states\n\n", "## Screens and states\n\n- Home — mockups/a.html\n\n")
    .replace("## Changes from current app\n\nnone\n", "## Changes from current app\n\n- added a button\n");
  writeFileSync(join(dir, "ux.md"), uxMd);

  const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const out = await maestro(p, ["ux", "settle", "settle-test", "--json"], { env });
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.json.commit, /^[0-9a-f]{40}$/);
});

function input(over: Record<string, unknown> = {}) {
  return {
    client_id: "client-1",
    slug: "review",
    kind: "element",
    url: "/page",
    title: "Page",
    viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
    target: { selector: "#thing", snippet: "Thing", box: { x: 1, y: 2, w: 3, h: 4 } },
    text: "Please adjust this",
    ...over,
  };
}

test("ux annotations --json returns framed annotations and marks delivered", async () => {
  const p = makeProject();
  commitInit(p.root);
  const store = openStore(join(p.root, ".maestro", "maestro.db"));

  // Create some annotations directly in the store
  await maestro(p, ["ux", "init", "cli-annotations", "--json"]);
  enqueue({ store, root: p.root, checkout: p.root, input: AnnotationInput.parse(input({ client_id: "cli-1", slug: "cli-annotations" })), now: 1000 });
  enqueue({ store, root: p.root, checkout: p.root, input: AnnotationInput.parse(input({ client_id: "cli-2", slug: "cli-annotations", text: "second issue" })), now: 2000 });
  store.close();

  // First call should return both annotations
  const out1 = await maestro(p, ["ux", "annotations", "cli-annotations", "--json"]);
  assert.equal(out1.code, 0, out1.stderr);
  assert.ok(Array.isArray(out1.json.annotations));
  assert.equal(out1.json.annotations.length, 2);
  // Check that text and snippet are framed
  assert.match(out1.json.annotations[0].text, /<maestro-message/);
  assert.match(out1.json.annotations[0].target.snippet, /<maestro-message/);
  assert.equal(out1.json.annotations[0].seq, 1);
  assert.equal(out1.json.annotations[1].seq, 2);

  // Second call should return empty (marked delivered)
  const out2 = await maestro(p, ["ux", "annotations", "cli-annotations", "--json"]);
  assert.equal(out2.code, 0, out2.stderr);
  assert.deepEqual(out2.json.annotations, []);
});

test("ux annotations without slug lists all queued annotations for this checkout", async () => {
  const p = makeProject();
  commitInit(p.root);
  const store = openStore(join(p.root, ".maestro", "maestro.db"));
  enqueue({ store, root: p.root, checkout: p.root, input: AnnotationInput.parse(input({ client_id: "all-a", slug: "first" })), now: 1000 });
  enqueue({ store, root: p.root, checkout: p.root, input: AnnotationInput.parse(input({ client_id: "all-b", slug: "second", text: "Another issue" })), now: 2000 });
  store.close();

  const out = await maestro(p, ["ux", "annotations", "--json"]);
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(out.json.annotations.map((a: { slug: string }) => a.slug), ["first", "second"]);
});

test("ux address <id> --reply T --json round-trips", async () => {
  const p = makeProject();
  commitInit(p.root);
  const store = openStore(join(p.root, ".maestro", "maestro.db"));

  await maestro(p, ["ux", "init", "cli-address", "--json"]);
  const a = enqueue({ store, root: p.root, checkout: p.root, input: AnnotationInput.parse(input({ client_id: "cli-addr" })), now: 1000 });
  store.close();

  // Address the annotation via CLI
  const addrOut = await maestro(p, ["ux", "address", a.id, "--reply", "Fixed in commit abc", "--json"]);
  assert.equal(addrOut.code, 0, addrOut.stderr);
  assert.equal(addrOut.json.id, a.id);
  assert.equal(addrOut.json.state, "addressed");
  assert.equal(addrOut.json.reply, "Fixed in commit abc");
});

test("ux address unknown id exits with error", async () => {
  const p = makeProject();
  commitInit(p.root);
  await maestro(p, ["ux", "init", "cli-address-err", "--json"]);

  const out = await maestro(p, ["ux", "address", "a_unknown", "--reply", "test"]);
  assert.equal(out.code, 1);
  assert.match(out.stderr, /unknown annotation/);
});

test("ux follow usage errors without slug", async () => {
  const p = makeProject();
  commitInit(p.root);
  const out = await maestro(p, ["ux", "follow"]);
  assert.equal(out.code, 2);
  assert.match(out.stderr, /usage.*ux follow/);
});
