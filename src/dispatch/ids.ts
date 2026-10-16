import { randomBytes } from "node:crypto";

/** `YYYYMMDDTHHMMSS-<role>-<hex6>`, in UTC. */
export function newRunId(role: string, now: number): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").slice(0, 15);
  return `${stamp}-${role}-${randomBytes(3).toString("hex")}`;
}
