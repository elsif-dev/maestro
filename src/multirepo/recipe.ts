import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

export type RecipeSourceKind = "compose" | "procfile" | "package-json" | "makefile" | "config";
export type RecipeSource = {
  kind: RecipeSourceKind;
  file: string;
  start?: string;
  stop?: string;
  health?: string;
  ports?: number[];
  width: number;
  procfileNames?: { chosen: string; extras: string[] };
};
export type StackRecipeProposal = {
  start?: string;
  stop?: string;
  health?: string;
  ports: number[];
  width: number;
  rssBytes: number;
  sources: { kind: RecipeSourceKind; file: string; fields: ("start" | "stop" | "health" | "ports")[] }[];
  notes: string[];
};

type RecordValue = Record<string, unknown>;
const isRecord = (value: unknown): value is RecordValue => value !== null && typeof value === "object" && !Array.isArray(value);

function readYaml(path: string): unknown {
  try { return parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

export function parseCompose(serviceDir: string): RecipeSource | undefined {
  const preferred = join(serviceDir, "docker-compose.yml");
  const file = existsSync(preferred) ? "docker-compose.yml" : "compose.yml";
  const path = join(serviceDir, file);
  if (!existsSync(path)) return undefined;
  const document = readYaml(path);
  if (!isRecord(document) || !isRecord(document.services)) return undefined;
  const services = Object.entries(document.services);
  const ports = new Set<number>();
  let health: string | undefined;
  for (const [, value] of services) {
    if (!isRecord(value)) return undefined;
    if (Array.isArray(value.ports)) {
      for (const entry of value.ports) {
        if (isRecord(entry)) {
          const published = entry.published;
          const port = typeof published === "number" ? published : typeof published === "string" && /^\d+$/.test(published) ? Number(published) : undefined;
          if (port !== undefined && Number.isInteger(port) && port >= 1 && port <= 65535) ports.add(port);
          continue;
        }
        if (typeof entry !== "string") continue;
        const parts = entry.split(":");
        if (parts.length < 2) continue;
        const hostPort = Number(parts.at(-2));
        if (Number.isInteger(hostPort) && hostPort >= 1 && hostPort <= 65535) ports.add(hostPort);
      }
    }
    if (health === undefined && isRecord(value.healthcheck) && Array.isArray(value.healthcheck.test)) {
      const [marker, ...args] = value.healthcheck.test;
      if ((marker === "CMD" || marker === "CMD-SHELL") && args.length > 0 && args.every((arg) => typeof arg === "string")) {
        const command = args.join(" ");
        if (command.trim()) health = command;
      }
    }
  }
  const source: RecipeSource = {
    kind: "compose", file,
    start: `docker compose -f ${file} up -d`,
    stop: `docker compose -f ${file} down`,
    ports: [...ports].sort((a, b) => a - b),
    width: services.length,
  };
  if (health !== undefined) source.health = health;
  return source;
}

export function parseMakefile(serviceDir: string): RecipeSource | undefined {
  const file = "Makefile";
  const path = join(serviceDir, file);
  if (!existsSync(path)) return undefined;
  let content: string;
  try { content = readFileSync(path, "utf8"); } catch { return undefined; }
  const targets = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+)*)\s*::?(?![=:])/.exec(line);
    if (match?.[1] !== undefined) for (const target of match[1].trim().split(/\s+/)) targets.add(target);
  }
  const source: RecipeSource = { kind: "makefile", file, width: 1 };
  if (targets.has("start")) source.start = "make start";
  if (targets.has("stop")) source.stop = "make stop";
  if (targets.has("health")) source.health = "make health";
  else if (targets.has("healthcheck")) source.health = "make healthcheck";
  return source.start || source.stop || source.health ? source : undefined;
}

export function parseProcfile(serviceDir: string): { source: RecipeSource; notes: string[] } | undefined {
  const file = "Procfile";
  const path = join(serviceDir, file);
  if (!existsSync(path)) return undefined;
  let content: string;
  try { content = readFileSync(path, "utf8"); } catch { return undefined; }
  const source: RecipeSource = { kind: "procfile", file, width: 1 };
  const extras: string[] = [];
  let chosen: string | undefined;
  for (const line of content.split(/\r?\n/)) {
    if (line.trimStart().startsWith("#")) continue;
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const name = line.slice(0, separator).trim();
    const command = line.slice(separator + 1).trim();
    if (!name || !command) continue;
    const normalized = name.toLowerCase();
    if (normalized === "stop") { source.stop ??= command; continue; }
    if (normalized === "health" || normalized === "healthcheck") { source.health ??= command; continue; }
    if (chosen === undefined) { chosen = name; source.start = command; }
    else extras.push(name);
  }
  if (source.start === undefined && source.stop === undefined && source.health === undefined) return undefined;
  if (chosen !== undefined) source.procfileNames = { chosen, extras };
  const notes = chosen === undefined ? [] : extras.map((extra) => `Procfile also defines '${extra}'; only '${chosen}' was used as start`);
  return { source, notes };
}

export function parsePackageJsonScripts(serviceDir: string): RecipeSource | undefined {
  const file = "package.json";
  const path = join(serviceDir, file);
  if (!existsSync(path)) return undefined;
  let document: unknown;
  try { document = JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
  if (!isRecord(document) || !isRecord(document.scripts)) return undefined;
  const scripts = document.scripts;
  const source: RecipeSource = { kind: "package-json", file, width: 1 };
  const command = (name: string) => name === "start" ? "npm start" : `npm run ${name}`;
  if (typeof scripts.start === "string") source.start = command("start");
  if (typeof scripts.stop === "string") source.stop = command("stop");
  if (typeof scripts.health === "string") source.health = command("health");
  else if (typeof scripts.healthcheck === "string") source.health = command("healthcheck");
  return source.start || source.stop || source.health ? source : undefined;
}

export function parseConfigPorts(serviceDir: string): RecipeSource | undefined {
  const file = ".maestro/config.yml";
  const document = readYaml(join(serviceDir, file));
  if (!isRecord(document) || !isRecord(document.services)) return undefined;
  const ports = Object.values(document.services).filter((value): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535);
  if (!ports.length) return undefined;
  return { kind: "config", file, ports: [...new Set(ports)].sort((a, b) => a - b), width: 0 };
}

export function mergeRecipeSources(sources: RecipeSource[], notes: string[] = []): StackRecipeProposal | undefined {
  if (!sources.length) return undefined;
  const ordered = [...sources].sort((a, b) => precedence(a.kind) - precedence(b.kind));
  let start: string | undefined;
  let stop: string | undefined;
  let health: string | undefined;
  const ports = new Set<number>();
  let width = 0;
  const provenance: StackRecipeProposal["sources"] = [];
  for (const source of ordered) {
    width += source.width;
    const fields: StackRecipeProposal["sources"][number]["fields"] = [];
    if (source.start !== undefined) {
      if (start === undefined) { start = source.start; fields.push("start"); }
    }
    if (source.stop !== undefined) {
      if (stop === undefined) { stop = source.stop; fields.push("stop"); }
    }
    if (source.health !== undefined) {
      if (health === undefined) { health = source.health; fields.push("health"); }
    }
    for (const port of source.ports ?? []) ports.add(port);
    if (source.ports?.length) fields.push("ports");
    provenance.push({ kind: source.kind, file: source.file, fields });
  }
  let procfileNotes = notes;
  const procfile = ordered.find((source) => source.kind === "procfile" && source.procfileNames !== undefined);
  if (procfile && start !== undefined) {
    const startWinner = ordered.find((source) => source.start !== undefined);
    if (startWinner?.kind === "makefile" || startWinner?.kind === "compose") {
      const label = startWinner.kind === "makefile" ? "Makefile's start target" : "the compose start command";
      procfileNotes = [procfile.procfileNames!.chosen, ...procfile.procfileNames!.extras].map((name) => `Procfile also defines '${name}'; only ${label} was used`);
    }
  }
  const proposal: StackRecipeProposal = {
    ports: [...ports].sort((a, b) => a - b),
    width: Math.max(1, width),
    rssBytes: Math.max(1, width) * 512 * 1024 * 1024,
    sources: provenance,
    notes: procfileNotes,
  };
  if (start !== undefined) proposal.start = start;
  if (stop !== undefined) proposal.stop = stop;
  if (health !== undefined) proposal.health = health;
  return proposal;
}

function precedence(kind: RecipeSourceKind): number {
  return ({ compose: 0, makefile: 1, procfile: 2, "package-json": 3, config: 4 })[kind];
}

export function detectStackRecipe(serviceDir: string): StackRecipeProposal | undefined {
  const compose = parseCompose(serviceDir);
  const makefile = parseMakefile(serviceDir);
  const parsedProcfile = parseProcfile(serviceDir);
  const packageJson = parsePackageJsonScripts(serviceDir);
  const config = parseConfigPorts(serviceDir);
  const sources = [compose, makefile, parsedProcfile?.source, packageJson, config].filter((source): source is RecipeSource => source !== undefined);
  return mergeRecipeSources(sources, parsedProcfile?.notes ?? []);
}

export function parsePortsInput(raw: string): { ok: true; ports: number[] } | { ok: false; error: string } {
  if (raw.trim() === "") return { ok: true, ports: [] };
  const values = raw.split(",").map((part) => part.trim());
  for (const value of values) {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > 65535) {
      return { ok: false, error: `Invalid port ${value}: ports must be whole numbers from 1 through 65535.` };
    }
  }
  return { ok: true, ports: [...new Set(values.map(Number))] };
}

export function parsePositiveIntInput(raw: string, label: string): { ok: true; value: number } | { ok: false; error: string } {
  const value = raw.trim();
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
    return { ok: false, error: `Invalid ${label} “${raw}”: enter a positive whole number.` };
  }
  return { ok: true, value: Number(value) };
}
