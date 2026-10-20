import { spawn } from "node:child_process";

type Event = { type?: unknown; data?: { parentID?: unknown; agent?: unknown } };
type Spawn = (file: string, argv: string[], options: { stdio: "ignore" }) => unknown;

/** Called with an injected prefix and spawn in tests; neither event data nor agent text enters a shell. */
export function handleAgentEvent(event: unknown, prefix: string | undefined, run: Spawn = spawn): void {
  try {
    const e = event as Event | null;
    if (e?.type !== "session.created" || !e.data?.parentID || typeof e.data.agent !== "string" || !prefix) return;
    const parsed: unknown = JSON.parse(prefix);
    if (!Array.isArray(parsed) || !parsed.length || !parsed.every(value => typeof value === "string")) return;
    const [file, ...args] = parsed as string[];
    if (!file) return;
    const child = run(file, [...args, "SubagentStart", "--detail", e.data.agent], { stdio: "ignore" });
    if (child && typeof child === "object" && "on" in child && typeof child.on === "function") {
      child.on("error", () => {});
    }
  } catch { /* hook is best effort */ }
}

type Context = { event: { subscribe(): AsyncIterable<unknown> } };

export default {
  id: "maestro.agent-event",
  setup(ctx: Context): void {
    const prefix = process.env.MAESTRO_AGENT_EVENT;
    try {
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe()) handleAgentEvent(event, prefix);
        } catch { /* subscription failure must not affect the worker */ }
      })();
    } catch { /* hook is best effort */ }
  },
};
