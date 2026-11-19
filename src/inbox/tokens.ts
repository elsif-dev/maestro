import { createHash, randomBytes } from "node:crypto";

export const WORKER_SCOPES = ["ask", "inbox", "send:controller"] as const;

export class InboxError extends Error {}

type TokenRow = {
  hash: string;
  run_id: string;
  scopes: string[];
  issued_at: number;
  revoked_at?: number;
  checkout?: string;
  kind?: string;
  scope?: string;
  session_id?: string;
  holder?: { pid: number; start: string; bootId: string };
};

export interface TokenStore {
  insertToken(token: TokenRow): void;
  findToken(hash: string): TokenRow | undefined;
  updateTokenIdentity?(hash: string, patch: { session_id?: string; holder?: { pid: number; start: string; bootId: string } }): void;
  revokeTokens(runId: string, at: number): void;
}

export const INVALID_TOKEN = "inbox: invalid or revoked token";

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function mintToken(
  store: TokenStore,
  runId: string,
  now: number,
  extraScopes: string[] = [],
  identity: { checkout?: string; kind?: string; scope?: string } = {},
): string {
  const token = randomBytes(32).toString("hex");
  store.insertToken({ hash: tokenHash(token), run_id: runId, scopes: [...WORKER_SCOPES, ...extraScopes], issued_at: now, ...identity });
  return token;
}

export function resolveToken(store: TokenStore, token: string | undefined): {
  runId: string; scopes: string[]; checkout?: string; kind?: string; scope?: string; sessionId?: string;
  holder?: { pid: number; start: string; bootId: string };
} {
  if (token === undefined) throw new InboxError(INVALID_TOKEN);
  const row = store.findToken(tokenHash(token));
  if (!row || row.revoked_at !== undefined) throw new InboxError(INVALID_TOKEN);
  return {
    runId: row.run_id,
    scopes: [...row.scopes],
    ...(row.checkout === undefined ? {} : { checkout: row.checkout }),
    ...(row.kind === undefined ? {} : { kind: row.kind }),
    ...(row.scope === undefined ? {} : { scope: row.scope }),
    ...(row.session_id === undefined ? {} : { sessionId: row.session_id }),
    ...(row.holder === undefined ? {} : { holder: row.holder }),
  };
}

export function refreshTokenIdentity(
  store: TokenStore,
  rawToken: string,
  patch: { sessionId: string } | { holder: { pid: number; start: string; bootId: string } },
): void {
  if (!store.updateTokenIdentity) throw new Error("token store cannot update identity");
  store.updateTokenIdentity(tokenHash(rawToken), "sessionId" in patch ? { session_id: patch.sessionId } : { holder: patch.holder });
}
