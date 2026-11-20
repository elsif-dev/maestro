import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { commitInit, makeProject, type Project } from "../helpers/project.ts";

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
    for (const n of ["ux_init", "ux_snapshot", "ux_revert", "ux_versions", "ux_check", "ux_settle"]) {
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
    assert.deepEqual(Object.keys(checked.structuredContent).sort(), ["findings", "settled"]);
    assert.ok(Array.isArray(checked.structuredContent.findings));
    assert.equal(checked.isError, undefined);
    assert.equal(checked.structuredContent.settled, "draft");
  } finally {
    await c.close();
  }
});

/** Build an Approved review whose manifest matches the live renderables, with optional drift. */
async function approvalFixture(c: Client, slug: string, o: { manifest?: "missing" | "corrupt"; mutate?: boolean } = {}) {
  const initRes = await c.call("ux_init", { slug });
  const dir = initRes.structuredContent.dir as string;
  const mockups = join(dir, "mockups");
  writeFileSync(join(mockups, "a.html"), "<html></html>");
  writeFileSync(join(dir, "ux.md"), readFileSync(join(dir, "ux.md"), "utf8")
    .replace("**Status:** Draft", "**Status:** Approved")
    .replace("## Screens and states\n\n", "## Screens and states\n\n- Home — mockups/a.html\n\n")
    .replace("## Changes from current app\n\nnone\n", "## Changes from current app\n\n- added a button\n"));
  const { hashRenderables } = await import("../../src/ux/renderables.ts");
  if (o.manifest !== "missing") {
    const record = o.manifest === "corrupt" ? "{" : `${JSON.stringify(hashRenderables(mockups))}\n`;
    writeFileSync(join(dir, "settled.json"), record);
  }
  if (o.mutate) writeFileSync(join(mockups, "a.html"), "<html>changed after approval</html>");
  return dir;
}

test("ux_check returns structured settlement states without tool errors", async () => {
  const states: Array<{ slug: string; opts: { manifest?: "missing" | "corrupt"; mutate?: boolean }; settled: string }> = [
    { slug: "mcp-settled", opts: {}, settled: "settled" },
    { slug: "mcp-changed", opts: { mutate: true }, settled: "changed" },
    { slug: "mcp-unhashed", opts: { manifest: "missing" }, settled: "unhashed" },
    { slug: "mcp-invalid", opts: { manifest: "corrupt" }, settled: "invalid" },
  ];
  for (const state of states) {
    const p = makeProject(); commitInit(p.root);
    const c = new Client(p);
    try {
      await c.init();
      await approvalFixture(c, state.slug, state.opts);
      const result = await c.call("ux_check", { slug: state.slug });
      assert.notEqual(result.isError, true, `${state.slug}: ${JSON.stringify(result)}`);
      assert.deepEqual(Object.keys(result.structuredContent).sort(), ["findings", "settled"]);
      assert.equal(result.structuredContent.settled, state.settled, `${state.slug}: ${JSON.stringify(result.structuredContent)}`);
      assert.ok(Array.isArray(result.structuredContent.findings));
      if (state.settled === "settled") assert.deepEqual(result.structuredContent.findings, []);
    } finally {
      await c.close();
    }
  }
});

test("ux_check on a structural-failure Draft stays draft without a tool error", async () => {
  const p = makeProject(); commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const initRes = await c.call("ux_init", { slug: "mcp-draft-broken" });
    const dir = initRes.structuredContent.dir as string;
    writeFileSync(join(dir, "ux.md"), readFileSync(join(dir, "ux.md"), "utf8")
      .replace("## Screens and states\n\n", "## Screens and states\n\n- Home — mockups/a.html\n\n"));
    rmSync(join(dir, "mockups"), { recursive: true, force: true });
    const result = await c.call("ux_check", { slug: "mcp-draft-broken" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(Object.keys(result.structuredContent).sort(), ["findings", "settled"]);
    assert.equal(result.structuredContent.settled, "draft");
    assert.ok(result.structuredContent.findings.some((f: { path: string; message: string }) => /invalid renderable tree/.test(f.message)), JSON.stringify(result.structuredContent.findings));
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
