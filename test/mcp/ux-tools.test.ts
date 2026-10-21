import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { commitInit, makeProject, type Project } from "../helpers/project.ts";
import { pending as pendingFeedback } from "../../src/ux/feedback.ts";

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "mcp-entry.ts");

type Msg = { id?: number; method?: string; result?: any; error?: any; params?: any };

class Client {
  child: ChildProcessWithoutNullStreams;
  private pending = new Map<number, (m: Msg) => void>();
  private nextId = 1;
  constructor(p: Project, env?: Record<string, string>) {
    this.child = spawn(process.execPath, [ENTRY, p.root], {
      cwd: p.root,
      env: { ...process.env, MCP_TEST_ENV: JSON.stringify({ ...p.ctx().env, ...env }) },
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
    const r = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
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

test("MCP tools/list includes all seven ux tools", async () => {
  const p = makeProject();
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const r = await c.request("tools/list", {});
    const names = r.result.tools.map((t: { name: string }) => t.name);
    for (const n of ["ux_init", "ux_snapshot", "ux_revert", "ux_versions", "ux_wait", "ux_check", "ux_settle"]) {
      assert.ok(names.includes(n), `missing ${n}`);
    }
  } finally {
    await c.close();
  }
});

test("ux_init then ux_snapshot then ux_versions round-trip", async () => {
  const p = makeProject();
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const initRes = await c.call("ux_init", { slug: "mcp-flow" });
    assert.equal(initRes.structuredContent.created, true);
    const dir = initRes.structuredContent.dir as string;
    writeFileSync(join(dir, "mockups", "a.html"), "<html></html>");

    const snap = await c.call("ux_snapshot", { slug: "mcp-flow", summary: "first" });
    assert.equal(snap.structuredContent.round, 0);
    assert.equal(snap.structuredContent.summary, "first");

    const versions = await c.call("ux_versions", { slug: "mcp-flow" });
    assert.equal(versions.structuredContent.rounds.length, 1);
    assert.equal(versions.structuredContent.rounds[0].round, 0);

    const checked = await c.call("ux_check", { slug: "mcp-flow" });
    assert.ok(Array.isArray(checked.structuredContent.findings));
  } finally {
    await c.close();
  }
});

test("ux_snapshot without feedback_through carries the cursor forward instead of consuming pending entries", async () => {
  const p = makeProject();
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const initRes = await c.call("ux_init", { slug: "mcp-carry-forward" });
    const dir = initRes.structuredContent.dir as string;
    writeFileSync(join(dir, "feedback.jsonl"), `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", page: "a", text: "move button" })}\n`);

    const snap = await c.call("ux_snapshot", { slug: "mcp-carry-forward", summary: "v0" });
    assert.equal(snap.structuredContent.feedback_through, null);

    const result = pendingFeedback(p.root, "mcp-carry-forward");
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].text, "move button");
  } finally {
    await c.close();
  }
});

test("ux_snapshot with an explicit feedback_through consumes entries up to that cursor", async () => {
  const p = makeProject();
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const initRes = await c.call("ux_init", { slug: "mcp-explicit-through" });
    const dir = initRes.structuredContent.dir as string;
    writeFileSync(
      join(dir, "feedback.jsonl"),
      [
        { at: "2026-01-01T00:00:02.000Z", page: "a", text: "later, written first" },
        { at: "2026-01-01T00:00:00.000Z", page: "a", text: "earliest" },
        { at: "2026-01-01T00:00:01.000Z", page: "a", text: "written last" },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    const snap = await c.call("ux_snapshot", { slug: "mcp-explicit-through", summary: "v0", feedback_through: "2026-01-01T00:00:02.000Z" });
    assert.equal(snap.structuredContent.feedback_through, "2026-01-01T00:00:02.000Z");
    assert.deepEqual(pendingFeedback(p.root, "mcp-explicit-through").entries, []);
  } finally {
    await c.close();
  }
});

test("ux_wait with a short timeout_sec returns timedOut true", async () => {
  const p = makeProject();
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    await c.call("ux_init", { slug: "mcp-wait" });
    const waited = await c.call("ux_wait", { slug: "mcp-wait", timeout_sec: 0.1 });
    assert.equal(waited.structuredContent.timedOut, true);
  } finally {
    await c.close();
  }
});

test("ux_revert on an unknown version is a tool error", async () => {
  const p = makeProject();
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    await c.call("ux_init", { slug: "mcp-revert" });
    const r = await c.request("tools/call", { name: "ux_revert", arguments: { slug: "mcp-revert", version: 9 } });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /no version v9/);
  } finally {
    await c.close();
  }
});
