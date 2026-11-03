import { realpathSync } from "node:fs";
import { dirname, isAbsolute, matchesGlob, relative, resolve } from "node:path";

type Decision = { permissionDecision: "allow" | "deny"; permissionDecisionReason: string };
const allow = (reason: string): Decision => ({ permissionDecision: "allow", permissionDecisionReason: reason });
const deny = (reason: string): Decision => ({ permissionDecision: "deny", permissionDecisionReason: reason });
const object = (v: unknown): Record<string, unknown> | undefined => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const within = (parent: string, child: string): boolean => { const rel = relative(parent, child); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); };

function existingRealPath(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if (object(error)?.code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return resolve(existingRealPath(parent), path.slice(parent.length + (parent === "/" ? 0 : 1)));
  }
}

function realGlob(glob: string): string {
  const parts = glob.split("/");
  const firstGlob = parts.findIndex((part) => /[*?[{]/.test(part));
  if (firstGlob < 0) return existingRealPath(glob);
  const prefix = parts.slice(0, firstGlob).join("/") || "/";
  return resolve(existingRealPath(prefix), ...parts.slice(firstGlob));
}

const mutators = new Set(["write", "search_replace", "hashline_edit", "Delete", "StrReplace", "EditNotebook", "write_file"]);
// The shell is allowed so docs roles (qa) can run tests (#143); the guard confines file tools only.
const indirect = new Set(["spawn_subagent", "image_gen", "image_edit", "workflow"]);

export function toolGuardDecision(payload: unknown, roots: string[], globs: string[] = []): Decision {
  try {
    if ((!roots.length && !globs.length) || [...roots, ...globs].some((path) => !isAbsolute(path) || path.split("/").includes(".."))) return deny("Invalid writable paths");
    const input = object(payload);
    const cwd = input?.cwd;
    const name = input?.tool_name ?? input?.toolName;
    const args = input?.tool_input ?? input?.toolInput;
    if (typeof cwd !== "string" || !isAbsolute(cwd) || typeof name !== "string" || !object(args)) return deny("Invalid hook payload");
    if (indirect.has(name)) return deny(`Tool ${name} can write outside allowed roots`);
    if (!mutators.has(name)) return allow("Read or MCP tool");
    const file = object(args)?.file_path;
    if (typeof file !== "string" || !file) return deny("Missing file_path");
    const target = existingRealPath(resolve(cwd, file));
    return roots.some((root) => within(existingRealPath(root), target)) || globs.some((glob) => matchesGlob(target, realGlob(glob)))
      ? allow("Write matches an allowed path") : deny("Write is outside allowed paths");
  } catch { return deny("Unable to verify tool path"); }
}

export async function runToolGuard(args: string[], stdin: AsyncIterable<string | Uint8Array>, stdout: { write(s: string): unknown }): Promise<number> {
  let decision: Decision;
  try {
    const roots: string[] = [];
    const globs: string[] = [];
    for (let i = 0; i < args.length; i += 2) {
      if (!args[i + 1]) throw new Error("Invalid guard arguments");
      if (args[i] === "--write") roots.push(args[i + 1]!);
      else if (args[i] === "--write-glob") globs.push(args[i + 1]!);
      else throw new Error("Invalid guard arguments");
    }
    let data = "";
    for await (const part of stdin) data += part.toString();
    decision = toolGuardDecision(JSON.parse(data), roots, globs);
  } catch { decision = deny("Invalid guard input"); }
  stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } })}\n`);
  return 0;
}
