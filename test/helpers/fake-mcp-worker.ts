import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeWorkerOpts = {
  /** The question body it asks once its MCP server connects; default "which db?". */
  question?: string;
};

/**
 * Writes an executable node script `<dir>/<name>` that stands in for a runtime binary
 * (e.g. installed on PATH as `claude`). It pulls the `--mcp-config` the real adapter
 * embeds in its argv, spawns that server (`node <main> mcp --worker`) with its own env
 * (which already carries `MIESTRO_RUN_TOKEN`), asks a question over MCP, keeps resuming
 * it until the controller answers, then prints the answer as a final stream-json
 * `result` event (Claude's shape) and exits 0.
 */
export function fakeMcpWorker(dir: string, name: string, opts: FakeWorkerOpts = {}): void {
  const question = opts.question ?? "which db?";
  const path = join(dir, name);
  const script = `#!/usr/bin/env node
const cp = require("child_process");

const argv = process.argv.slice(2);
const i = argv.indexOf("--mcp-config");
const cfg = JSON.parse(argv[i + 1]);
const server = cfg.mcpServers.miestro;
const child = cp.spawn(server.command, server.args, { env: process.env, stdio: ["pipe", "pipe", "pipe"] });

const pending = new Map();
let buf = "";
child.stdout.on("data", (d) => {
  buf += d.toString();
  for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    const resolve = pending.get(m.id);
    if (resolve) {
      pending.delete(m.id);
      resolve(m);
    }
  }
});

let nextId = 1;
function req(method, params) {
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}
function call(toolName, args) {
  return req("tools/call", { name: toolName, arguments: args });
}

(async () => {
  await req("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-worker", version: "0" } });
  notify("notifications/initialized", {});

  let sc = (await call("ask", { body: ${JSON.stringify(question)} })).result.structuredContent;
  while (sc.status === "pending") {
    sc = (await call("ask", { id: sc.id })).result.structuredContent;
  }
  const answer = sc.status === "answered" ? sc.answer : JSON.stringify(sc);

  child.stdin.end();
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: answer }) + "\\n");
  child.once("exit", () => process.exit(0));
})().catch((e) => {
  process.stderr.write(String((e && e.stack) || e) + "\\n");
  process.exit(1);
});
`;
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}
