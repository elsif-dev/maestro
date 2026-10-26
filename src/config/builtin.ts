import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { z } from "zod";
import { ConfigError, formatIssues, NAME_RE, RoleObject, WEIGHTS } from "./schema.ts";

type Obj = Record<string, any>;
export const BUILTIN_DIR = fileURLToPath(new URL("../../agents/", import.meta.url));
const SOURCE = "agents/agents.yml";
const BuiltinSchema = z.record(
  z.string().regex(NAME_RE),
  RoleObject.extend({ weight: z.enum(WEIGHTS), prompt_file: z.string().min(1) }),
);

/** Read the package's agent definitions and inline their persona prompts. */
export function loadBuiltins(dir = BUILTIN_DIR): Record<string, Obj> {
  let source: string;
  try { source = readFileSync(join(dir, "agents.yml"), "utf8"); }
  catch (error) { throw new ConfigError([`${SOURCE}: ${error instanceof Error ? error.message : String(error)}`]); }

  const doc = parseDocument(source);
  if (doc.errors.length) {
    const error = doc.errors[0]!;
    throw new ConfigError([`${SOURCE}: not valid YAML: ${error.message.split("\n")[0]}`]);
  }
  let data: unknown;
  try { data = doc.toJS({ maxAliasCount: 100 }); }
  catch (error) { throw new ConfigError([`${SOURCE}: ${error instanceof Error ? error.message : String(error)}`]); }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new ConfigError([`${SOURCE}: top level must be a mapping`]);
  }
  const parsed = BuiltinSchema.safeParse(data);
  if (!parsed.success) throw new ConfigError(formatIssues(parsed.error.issues, data, SOURCE));

  const builtins: Record<string, Obj> = {};
  for (const [name, role] of Object.entries(parsed.data)) {
    const path = resolve(dir, role.prompt_file);
    const rel = relative(dir, path);
    if (isAbsolute(role.prompt_file) || rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      throw new ConfigError([`${SOURCE}: ${name}.prompt_file: must be relative and inside agents/`]);
    }
    let prompt: string;
    try { prompt = readFileSync(path, "utf8"); }
    catch (error) { throw new ConfigError([`${SOURCE}: ${name}.prompt_file: ${error instanceof Error ? error.message : String(error)}`]); }
    if (!prompt.trim()) throw new ConfigError([`${SOURCE}: ${name}.prompt_file: is empty`]);
    const { prompt_file: _promptFile, ...rest } = role;
    builtins[name] = { ...rest, prompt };
  }
  return builtins;
}

/** Add enabled package roles underneath project role patches without changing either input. */
export function applyBuiltins(
  data: Obj,
  builtins: Record<string, Obj>,
  fileFor: (path: PropertyKey[]) => string,
): { data: Obj; errors: string[] } {
  const errors: string[] = [];
  const known = Object.keys(builtins);
  // merge-queue is enabled by default like every other built-in: enqueue must be able
  // to start a drain without a project opting in first.
  const selected = data.agents === undefined ? known : Array.isArray(data.agents) ? data.agents : [];
  const enabled = new Set<string>();
  selected.forEach((name: unknown, index: number) => {
    if (typeof name !== "string" || !Object.hasOwn(builtins, name)) {
      errors.push(`${fileFor(["agents", index])}: agents[${index}]: unknown agent ${String(name)}; known: ${known.join(", ")}`);
    } else enabled.add(name);
  });
  if (data.roles !== undefined && (data.roles === null || typeof data.roles !== "object" || Array.isArray(data.roles))) {
    return { data, errors };
  }
  const patches = (data.roles ?? {}) as Obj;
  const roles: Obj = {};
  for (const name of known) {
    if (!enabled.has(name)) continue;
    const patch = Object.hasOwn(patches, name) ? patches[name] : {};
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
      roles[name] = patch;
      continue;
    }
    const role = { ...builtins[name], ...patch };
    if (Object.hasOwn(patch, "prompt_file") && !Object.hasOwn(patch, "prompt")) delete role.prompt;
    roles[name] = role;
  }
  for (const [name, patch] of Object.entries(patches)) {
    if (Object.hasOwn(builtins, name)) {
      if (!enabled.has(name)) errors.push(`${fileFor(["roles", name])}: roles.${name}: ${name} is a built-in agent that is not enabled; add it to agents`);
    } else roles[name] = patch;
  }
  return { data: { ...data, roles }, errors };
}
