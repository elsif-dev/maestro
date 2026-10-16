import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeProject } from "../helpers/project.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");

test("miestro mcp serves the six tools over stdio and routes _run through the CLI", async () => {
  const p = makeProject();
  const c = spawn(process.execPath, [MAIN, "mcp"], { cwd: p.root, env: p.ctx().env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (m: any) => void>();
  let buf = "";
  c.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      pending.get(m.id)?.(m);
    }
  });
  let next = 1;
  const req = (method: string, params: unknown): Promise<any> =>
    new Promise((res) => {
      const id = next++;
      pending.set(id, res);
      c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  try {
    const init = await req("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    assert.ok(init.result, JSON.stringify(init));
    c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const list = await req("tools/list", {});
    assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name).sort(), [
      "costs", "dispatch", "resume", "status", "stop", "wait",
    ]);
    const d = await req("tools/call", { name: "dispatch", arguments: { role: "explorer", brief: "find it" } });
    const id = d.result.structuredContent.run_id as string;
    assert.match(id, /-explorer-/);
    const w = await req("tools/call", { name: "wait", arguments: { ids: [id], for: 30 } });
    assert.equal(w.result.structuredContent.reports[0].status, "done");
  } finally {
    await new Promise<void>((r) => {
      c.once("exit", () => r());
      c.stdin.end();
    });
  }
});
