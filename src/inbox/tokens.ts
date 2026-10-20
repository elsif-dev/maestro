import { createHash, randomBytes } from "node:crypto";

export const WORKER_SCOPES = ["ask", "inbox", "send:controller"] as const;

export class InboxError extends Error {}

type TokenRow = {
  hash: string;
  run_id: string;
  scopes: string[];
  issued_at: number;
  revoked_at?: number;
};

export interface TokenStore {
  insertToken(token: TokenRow): void;
  findToken(hash: string): TokenRow | undefined;
  revokeTokens(runId: string, at: number): void;
}

export const INVALID_TOKEN = "inbox: invalid or revoked token";

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function mintToken(store: TokenStore, runId: string, now: number, extraScopes: string[] = []): string {
  const token = randomBytes(32).toString("hex");
  store.insertToken({ hash: tokenHash(token), run_id: runId, scopes: [...WORKER_SCOPES, ...extraScopes], issued_at: now });
  return token;
}

export function resolveToken(store: TokenStore, token: string | undefined): { runId: string; scopes: string[] } {
  if (token === undefined) throw new InboxError(INVALID_TOKEN);
  const row = store.findToken(tokenHash(token));
  if (!row || row.revoked_at !== undefined) throw new InboxError(INVALID_TOKEN);
  return { runId: row.run_id, scopes: [...row.scopes] };
}
