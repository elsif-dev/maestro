import { join } from "node:path";
import { ConfigError } from "./schema.ts";

export function leaseDbPath(env: Record<string, string | undefined>, homedir: () => string): string {
  const home = env.MAESTRO_HOME || env.HOME || homedir();
  return join(home, ".maestro", "leases.db");
}

export function claudeConfigDir(env: Record<string, string | undefined>): string | undefined {
  if (env.CLAUDE_CONFIG_DIR) return env.CLAUDE_CONFIG_DIR;
  return env.HOME ? join(env.HOME, ".claude") : undefined;
}

export function leaseCapacity(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new ConfigError([`MAESTRO_LEASE_CAPACITY must be a positive integer; got ${JSON.stringify(value)}`]);
  }
  return Number(value);
}
