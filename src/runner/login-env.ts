import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";

const MARK = "__MAESTRO_LOGIN_ENV__";
/** Vars a login shell may reset that still describe the worker, not its toolchain. */
const KEEP = new Set(["HOME", "USER", "SHELL", "TERM", "PWD", "OLDPWD", "SHLVL", "_"]);

/**
 * `env` with its values re-resolved by the user's interactive shell started in `cwd` (#327).
 *
 * The attempt env is a snapshot of the dispatcher's own env, so its PATH carries whatever
 * per-directory toolchain (mise, asdf, direnv, nix…) the dispatcher's profile activated for
 * the dispatcher's cwd. Worker runtimes snapshot the user's interactive shell config in the
 * run's cwd, and its rc (~/.bashrc, ~/.zshrc, config.fish) is where activation hooks live, so
 * the worktree's own toolchain wins; host-side prepare must match it. Not a login shell: bash
 * would read its profile instead of ~/.bashrc, and macOS's path_helper would reorder PATH. Only vars already
 * in `env` change (Maestro's own and identity vars never do), so the allowlist still holds.
 * Without SHELL, or when the shell fails, hangs or prints no env, `env` comes back unchanged.
 */
export function resolveLoginEnv(
  env: Record<string, string>,
  cwd: string,
  o: { node: string; timeoutMs?: number; keep?: Iterable<string> },
): Record<string, string> {
  const shell = env.SHELL;
  if (!shell) return env;
  const print = `exec '${o.node.replaceAll("'", `'\\''`)}' -e 'process.stdout.write("${MARK}"+JSON.stringify(process.env))'`;
  let resolved: Record<string, unknown>;
  try {
    // Detached: an interactive shell must not take over the runner's terminal for job control.
    // Node honors `detached` (setsid) in spawnSync too; its types only omit it.
    const options = {
      cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], detached: true,
      timeout: o.timeoutMs ?? 5_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024,
    } as SpawnSyncOptionsWithStringEncoding;
    const r = spawnSync(shell, ["-i", "-c", print], options);
    if (r.status !== 0 || typeof r.stdout !== "string") return env;
    const at = r.stdout.lastIndexOf(MARK);
    if (at < 0) return env;
    resolved = JSON.parse(r.stdout.slice(at + MARK.length)) as Record<string, unknown>;
  } catch {
    return env;
  }
  // `keep`: vars the config's `env:` set (#379); an explicit config value beats the user's rc.
  const keep = new Set(o.keep ?? []);
  const out = { ...env };
  for (const key of Object.keys(env)) {
    const value = resolved[key];
    if (KEEP.has(key) || keep.has(key) || key.startsWith("MAESTRO_") || typeof value !== "string") continue;
    out[key] = key === "PATH" ? mergePath(value, env.PATH ?? "") : value;
  }
  return out;
}

/** The resolved PATH first, then any dir of the attempt's PATH it dropped, so a profile that resets PATH loses nothing. */
function mergePath(resolved: string, original: string): string {
  const dirs = resolved.split(":");
  const seen = new Set(dirs);
  for (const dir of original.split(":")) if (dir && !seen.has(dir)) { seen.add(dir); dirs.push(dir); }
  return dirs.join(":");
}
