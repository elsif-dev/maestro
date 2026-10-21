import { execFile, spawn } from "node:child_process";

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

type Exec = (file: string, args: string[]) => Promise<string>;

const execText: Exec = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 10_000 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
});

/** The `_inbox-pending` reminder line for `prefix` (a JSON argv), or "" on any error or bad prefix. No shell. */
export async function inboxNudgeText(prefix: string | undefined, exec: Exec = execText): Promise<string> {
  try {
    if (!prefix) return "";
    const parsed: unknown = JSON.parse(prefix);
    if (!Array.isArray(parsed) || !parsed.length || !parsed.every(v => typeof v === "string")) return "";
    const [file, ...args] = parsed as string[];
    if (!file) return "";
    return (await exec(file, [...args, "--event", "PostToolUse", "--format", "text"])).trim();
  } catch {
    return "";
  }
}

type TextPart = { type: "text"; text: string };
/** opencode 2.x `tool.hook("execute.after")` payload, as read from the 2.1.1 build. */
export type ToolAfter = { status?: unknown; result?: { output?: unknown; content?: string | unknown[] } };

/**
 * Appends `text` to what the model sees from a completed tool call. opencode renders
 * `result.content` (a string, a non-empty part list, or else the stringified `output`)
 * after the hook returns, so the reminder rides along as one more text part.
 */
export function appendToToolResult(e: ToolAfter, text: string): void {
  if (!text || e.status !== "completed" || !e.result) return;
  const r = e.result;
  const part: TextPart = { type: "text", text };
  if (typeof r.content === "string") r.content = `${r.content}\n\n${text}`;
  else if (Array.isArray(r.content) && r.content.length > 0) r.content = [...r.content, part];
  else {
    let output: string;
    try { output = typeof r.output === "string" ? r.output : JSON.stringify(r.output) ?? String(r.output); } catch { output = String(r.output); }
    r.content = [{ type: "text", text: output }, part];
  }
}

type Context = {
  event: { subscribe(): AsyncIterable<unknown> };
  tool?: { hook?(name: string, fn: (e: ToolAfter) => unknown): unknown };
};

/**
 * Registers the inbox reminder on opencode 2.x's `ctx.tool.hook("execute.after")`.
 * opencode 2.1.1 calls only `setup(ctx)`; the 1.x `server`/`"tool.execute.after"` hooks never run.
 */
export function registerInboxNudge(ctx: Context, prefix: string | undefined, nudge: (prefix: string) => Promise<string> = inboxNudgeText): void {
  try {
    if (!prefix || typeof ctx.tool?.hook !== "function") return;
    const registered = ctx.tool.hook("execute.after", async (e) => {
      try { appendToToolResult(e, await nudge(prefix)); } catch { /* best effort */ }
    });
    if (registered && typeof (registered as Promise<unknown>).catch === "function") (registered as Promise<unknown>).catch(() => {});
  } catch { /* hook is best effort */ }
}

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
    registerInboxNudge(ctx, process.env.MAESTRO_INBOX_NUDGE);
  },
};
