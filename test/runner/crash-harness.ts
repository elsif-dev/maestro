// Installs the runner's crash handlers with a fake mux, then throws, so a test can
// observe the real exit path: the end event must be awaited (up to its cap) before exit.
import { writeFileSync } from "node:fs";
import type { Multiplexer } from "../../src/mux/mux.ts";
import { installCrashHandlers } from "../../src/runner/run.ts";

const [markerPath] = process.argv.slice(2);

const mux: Multiplexer = {
  name: "cmux",
  capabilities: new Set(["agent"]),
  async host() { return {}; },
  async alive() { return true; },
  async close() { return "closed"; },
  async label() {},
  async agentEvent(_ref, event) {
    if (event.source !== "claude" || event.event !== "SessionEnd") throw new Error("wrong crash event");
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(markerPath!, "reported");
  },
};

installCrashHandlers(mux, () => ({ surface: "x" }), "claude");

setTimeout(() => { throw new Error("boom"); }, 10);
