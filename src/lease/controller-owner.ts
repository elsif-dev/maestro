import { createHmac, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What a controller's explicit-lease ownership is bound to: its Claude session, or failing that its Claude process. */
export type ControllerIdentity = { sessionId: string } | { holder: { pid: number; start: string; bootId: string } };

/** Per-call identity supplied by a shared MCP host for the authenticated caller. */
export type CallerIdentity = {
  cwd: string;
  checkout: string;
  sessionId?: string;
  holder?: { pid: number; start: string; bootId: string };
};

/** Resolve cwd and checkout on each tool invocation; sessionId and holder are optional identity details. */
export type CallerIdentityResolver = () => CallerIdentity;

/** Reads, or creates once with mode 0600, the per-user secret that keys controller owner HMACs. */
function ownerSecret(dbPath: string): string {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const path = join(dirname(dbPath), "controller-owner.secret");
  // Write privately, then link into place: concurrent servers never read a created-but-empty secret.
  const staging = `${path}.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(staging, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
    linkSync(staging, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    rmSync(staging, { force: true });
  }
  const secret = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error(`maestro: controller lease secret ${path} is malformed; delete it and retry.`);
  return secret;
}

/**
 * The controller's explicit-lease owner key. Stable for one Claude session in one checkout, so it survives
 * MCP reconnects and `session restart` (which resumes the same session id); unguessable by other owners,
 * who never see the per-user secret.
 */
export function controllerOwnerKey(dbPath: string, identity: ControllerIdentity, checkout: string): string {
  const subject = "sessionId" in identity
    ? `session\0${identity.sessionId}`
    : `process\0${identity.holder.pid}\0${identity.holder.start}\0${identity.holder.bootId}`;
  return createHmac("sha256", ownerSecret(dbPath)).update(`${subject}\0${checkout}`).digest("hex");
}
