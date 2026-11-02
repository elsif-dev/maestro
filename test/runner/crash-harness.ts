// Installs the runner's crash handlers with a fake mux, then throws, so a test can
// observe the real exit path: the end event must be awaited (up to its cap) before exit.
import { appendFileSync, writeFileSync } from "node:fs";
import type { Multiplexer } from "../../src/mux/mux.ts";
import { installCrashHandlers } from "../../src/runner/run.ts";

const [markerPath, mode] = process.argv.slice(2);

const mux: Multiplexer = {
  name: "cmux",
  capabilities: new Set(["agent"]),
  async host() { return {}; },
  async alive() { return true; },
  async close() { return "closed"; },
  async label() {},
  async agentEvent(_ref, event) {
    if (event.source !== "claude") throw new Error("wrong crash source");
    if (mode === "ordered") {
      if (event.event === "SessionStart") await new Promise((r) => setTimeout(r, 200));
      appendFileSync(markerPath!, event.event + "\n");
    } else {
      if (event.event !== "SessionEnd") throw new Error("wrong crash event");
      await new Promise((r) => setTimeout(r, 100));
      writeFileSync(markerPath!, "reported");
    }
  },
};

if (mode === "ordered") {
  let chain = Promise.resolve();
  chain = chain.then(() => mux.agentEvent!({ surface: "x" }, { source: "claude", event: "SessionStart" }));
  installCrashHandlers(mux, () => ({ surface: "x" }), "claude", (ref) => {
    chain = chain.then(() => mux.agentEvent!(ref, { source: "claude", event: "SessionEnd" }));
    return chain;
  });
} else if (mode === "stalled") {
  installCrashHandlers(mux, () => ({ surface: "x" }), "claude", () => new Promise<void>(() => {}));
} else {
  installCrashHandlers(mux, () => ({ surface: "x" }), "claude");
}

setTimeout(() => {
  // In stalled mode the marker records the crash time, so the test can time the
  // capped exit without counting Node startup.
  if (mode === "stalled") writeFileSync(markerPath!, String(Date.now()));
  throw new Error("boom");
}, 10);
