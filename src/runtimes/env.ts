const ALLOWED = new Set([
  "HOME", "PATH", "TERM", "LANG", "USER", "SHELL", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "MAESTRO_RUN_TOKEN", "MAESTRO_AGENT_EVENT",
]);

/** Attempt env var listing, comma-separated, the vars the config's `env:` set (#379); the runner strips it before spawning. */
export const PINNED_ENV = "MAESTRO_PINNED_ENV";

/** The worker's env: an allowlist, never a scrub list. */
export function workerEnv(base: Record<string, string>, passthrough: string[], runId: string): Record<string, string> {
  const extra = new Set(passthrough);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== "string") continue;
    if (ALLOWED.has(k) || k.startsWith("LC_") || extra.has(k)) out[k] = v;
  }
  out.MAESTRO_RUN_ID = runId;
  return out;
}
