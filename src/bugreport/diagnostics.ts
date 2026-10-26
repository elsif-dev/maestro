import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, arch, platform, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config/schema.ts";
import { VERSION } from "../version.ts";
import { redact } from "./redact.ts";

export type Diagnostics = {
  maestro: { version: string; sha: string };
  plugin: { version: string };
  node: string;
  os: string;
  runtimes: { claude: string; codex: string; opencode: string; grok: string };
  multiplexer: string;
  runLogs: { run: string; tail: string }[];
};

export type DiagnosticsOptions = {
  env: Record<string, string>; cwd: string; projectRoot: string;
  cfg?: Config; runs?: string[]; bins?: Partial<Record<"claude" | "codex" | "opencode" | "grok", string>>;
};

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export function projectRootFor(cwd: string): string {
  try { return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 }).trim(); }
  catch { return cwd; }
}

function version(bin: string, env: Record<string, string>): string {
  try { return execFileSync(bin, ["--version"], { env, encoding: "utf8", timeout: 1500 }).split(/\r?\n/)[0] || "not found"; }
  catch { return "not found"; }
}

function logTail(dir: string, run: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(run)) throw new Error(`invalid run id: ${run}`);
  if (!existsSync(dir)) return "(no log found)";
  const files = readdirSync(dir).filter(name => name.startsWith(`${run}.`) && (name.endsWith(".view.log") || /^\d+\.jsonl$/.test(name.slice(run.length + 1))))
    .map(name => ({ name, mtime: statSync(join(dir, name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  if (!files.length) return "(no log found)";
  const lines = readFileSync(join(dir, files[0]!.name), "utf8").replace(/\n$/, "").split(/\r?\n/);
  return lines.slice(-40).map(line => line.slice(0, 500)).join("\n");
}

export function collectDiagnostics(o: DiagnosticsOptions): Diagnostics {
  const clean = (s: string) => redact(s, { env: o.env, projectRoot: o.projectRoot, home: homedir() });
  let sha = "unknown";
  if (existsSync(join(packageRoot, ".git"))) {
    try { sha = execFileSync("git", ["-C", packageRoot, "rev-parse", "--short", "HEAD"], { encoding: "utf8", timeout: 1500 }).trim(); }
    catch { /* Package without git metadata. */ }
  }
  let pluginVersion = "unknown";
  try { pluginVersion = String(JSON.parse(readFileSync(join(packageRoot, "plugin/.claude-plugin/plugin.json"), "utf8")).version ?? "unknown"); }
  catch { /* Published package may omit the plugin. */ }
  return {
    maestro: { version: clean(VERSION), sha: clean(sha) }, plugin: { version: clean(pluginVersion) },
    node: clean(process.version), os: clean(`${platform()} ${release()} ${arch()}`),
    runtimes: { claude: clean(version(o.bins?.claude ?? "claude", o.env)), codex: clean(version(o.bins?.codex ?? "codex", o.env)), opencode: clean(version(o.bins?.opencode ?? "opencode", o.env)), grok: clean(version(o.bins?.grok ?? "grok", o.env)) },
    multiplexer: clean(o.cfg?.multiplexer ?? "unknown"),
    runLogs: (o.runs ?? []).map(run => ({
      run: clean(run),
      tail: clean(logTail(o.cfg ? join(o.cfg.dir, "runs") : join(o.projectRoot, ".maestro", "runs"), run)),
    })),
  };
}
