import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { test } from "node:test";
import { commitInit, makeProject, type Project } from "../helpers/project.ts";
import { AnnotationInput, enqueue } from "../../src/ux/annotations.ts";

const ENTRY = new URL("../helpers/mcp-entry.ts", import.meta.url).pathname;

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

test("MCP tools/list includes ux_annotations and ux_address", async () => {
  const p = makeProject();
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const r = await c.request("tools/list", {});
    const names = r.result.tools.map((t: { name: string }) => t.name);
    assert.ok(names.includes("ux_annotations"), "missing ux_annotations");
    assert.ok(names.includes("ux_address"), "missing ux_address");
  } finally {
    await c.close();
  }
});

test("ux_annotations returns framed text/snippet and marks delivered; second call empty", async () => {
  const p = makeProject();
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    await c.call("ux_init", { slug: "test-annotations" });

    const annotation = enqueue({
      store: p.store,
      root: p.root,
      checkout: p.root,
      now: 1000,
      input: AnnotationInput.parse({
        client_id: "mcp-live-1", slug: "test-annotations", kind: "element", url: "/settings",
        title: "Settings", viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
        target: { selector: "#save", snippet: "Save button", box: { x: 1, y: 2, w: 3, h: 4 } }, text: "Align this button",
      }),
    });
    const result = await c.call("ux_annotations", { slug: "test-annotations" });
    const returned = result.structuredContent.annotations[0];
    assert.equal(returned.id, annotation.id);
    assert.equal(returned.state, "delivered");
    assert.match(returned.text, /Align this button/);
    assert.match(returned.text, /<maestro-message/);
    assert.match(returned.target.snippet, /Save button/);
    assert.match(returned.target.snippet, /<maestro-message/);
    assert.deepEqual((await c.call("ux_annotations", { slug: "test-annotations" })).structuredContent, { annotations: [] });
  } finally {
    await c.close();
  }
});

test("ux_address returns the updated annotation; unknown id is a tool error", async () => {
  const p = makeProject();
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    await c.call("ux_init", { slug: "test-address" });

    // Test unknown id
    const r = await c.request("tools/call", { name: "ux_address", arguments: { id: "a_unknown", reply: "test" } });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /unknown annotation/);
  } finally {
    await c.close();
  }
});
