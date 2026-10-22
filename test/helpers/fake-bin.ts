import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeOpts = {
  stdout?: string;
  stderr?: string;
  status?: number;
  /** Milliseconds to sleep before exiting, or "forever". "forever" also starts a grandchild `sleep` in the same group. */
  sleep?: number | "forever";
  /** Exit only after this file exists. */
  waitFor?: string;
  trapTerm?: boolean;
};

export type FakeConfig = FakeOpts & {
  /** Options merged over the base when the joined argv contains the key. First match wins. */
  byArgs?: Record<string, FakeOpts>;
};

/**
 * Writes an executable node script `<dir>/<name>`. It appends one JSON line
 * {argv, env, cwd, pid, pgid, stdin} to `<dir>/<name>.calls`, and for
 * `sleep: "forever"` writes the grandchild's pid to `<dir>/<name>.child`.
 */
export function fakeBin(dir: string, name: string, cfg: FakeConfig = {}): void {
  const { byArgs = {}, ...base } = cfg;
  const path = join(dir, name);
  const script = `#!/usr/bin/env node
const fs = require("fs");
const cp = require("child_process");
const cfg = ${JSON.stringify({ base, byArgs })};
const argv = process.argv.slice(2);
let o = cfg.base;
for (const [k, v] of Object.entries(cfg.byArgs)) {
  if (argv.join(" ").includes(k)) { o = { ...o, ...v }; break; }
}
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
let pgid = null;
try { pgid = Number(fs.readFileSync("/proc/self/stat", "utf8").split(")").pop().trim().split(" ")[2]); } catch {}
fs.appendFileSync(${JSON.stringify(path + ".calls")}, JSON.stringify({ argv, env: process.env, cwd: process.cwd(), pid: process.pid, pgid, stdin }) + "\\n");
if (o.trapTerm) process.on("SIGTERM", () => {});
if (o.stdout) fs.writeSync(1, o.stdout);
if (o.stderr) fs.writeSync(2, o.stderr);
if (o.waitFor) {
  const timer = setInterval(() => { if (fs.existsSync(o.waitFor)) { clearInterval(timer); process.exit(o.status || 0); } }, 10);
} else if (o.sleep === "forever") {
  const c = cp.spawn("sleep", ["1000"], { stdio: "ignore" });
  fs.writeFileSync(${JSON.stringify(path + ".child")}, String(c.pid));
  setInterval(() => {}, 1000);
} else if (typeof o.sleep === "number") {
  setTimeout(() => process.exit(o.status || 0), o.sleep);
} else {
  process.exit(o.status || 0);
}
`;
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}
