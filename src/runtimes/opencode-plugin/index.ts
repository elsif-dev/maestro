import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Opencode 2.1.1 plugin API discovery:
 * - The v2 plugin types (@opencode-ai/plugin) define a `Hooks` interface with
 *   `"tool.execute.after": (input, output) => Promise<void>` where
 *   `output = { title: string; output: string; metadata: any }`.
 * - The `output.output` field is mutable and can be modified to append text
 *   that the model will see.
 * - The plugin function receives `PluginInput` and returns `Hooks`.
 * - The current plugin uses a legacy `setup(ctx)` shape with `ctx.event.subscribe()`
 *   for session events; the `tool.execute.after` hook must be returned in the
 *   `Hooks` object from the plugin function.
 */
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

/**
 * Runs the inbox nudge command and returns its stdout (trimmed).
 * Uses execFile with no shell. Returns "" on any error or bad prefix.
 */
export async function inboxNudgeText(prefix: string | undefined, exec: (file: string, args: string[]) => Promise<string> = async (file, args) => {
  const { stdout } = await execFileAsync(file, args);
  return stdout;
}): Promise<string> {
  try {
    if (!prefix) return "";
    const parsed: unknown = JSON.parse(prefix);
    if (!Array.isArray(parsed) || !parsed.length || !parsed.every(v => typeof v === "string")) return "";
    const [file, ...args] = parsed as string[];
    if (!file) return "";
    const argv = [...args, "--event", "PostToolUse", "--format", "text"];
    const stdout = await exec(file, argv);
    return stdout.trim();
  } catch {
    return "";
  }
}

type Context = { event: { subscribe(): AsyncIterable<unknown> } };

// PluginInput and Hooks types from @opencode-ai/plugin (v2)
type PluginInput = {
  client: unknown;
  project: unknown;
  directory: string;
  worktree: string;
  experimental_workspace: { register(type: string, adapter: unknown): void };
  serverUrl: URL;
  $: unknown;
};

type ToolExecuteAfterInput = {
  tool: string;
  sessionID: string;
  callID: string;
  args: any;
};

type ToolExecuteAfterOutput = {
  title: string;
  output: string;
  metadata: any;
};

type Hooks = {
  dispose?: () => Promise<void>;
  event?: (input: { event: unknown }) => Promise<void>;
  "tool.execute.after"?: (input: ToolExecuteAfterInput, output: ToolExecuteAfterOutput) => Promise<void>;
  [key: string]: unknown;
};

const plugin: (input: PluginInput) => Promise<Hooks> = async () => {
  const hooks: Hooks = {};

  // Session event hook (legacy setup)
  hooks.event = async ({ event }) => {
    const prefix = process.env.MAESTRO_AGENT_EVENT;
    handleAgentEvent(event, prefix);
  };

  // Tool after hook for inbox nudge
  hooks["tool.execute.after"] = async (_input, output) => {
    try {
      const prefix = process.env.MAESTRO_INBOX_NUDGE;
      if (!prefix) return;
      const text = await inboxNudgeText(prefix);
      if (text) {
        output.output = output.output ? `${output.output}\n\n${text}` : text;
      }
    } catch {
      // best effort, never throw into opencode
    }
  };

  return hooks;
};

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
  server: plugin,
};