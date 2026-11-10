/**
 * The attempt env a granted lease adds, shared by the immediate grant (gate.ts) and the
 * waiter's grant (wait.ts). The prepare script runs `"$MAESTRO_LEASE_NODE" ["$MAESTRO_LEASE_MAIN"]
 * _lease adopt|release`, so every grant path must set all four (#213).
 */
export function leaseAttemptEnv(
  env: Record<string, string>, row: { id: number; proof: string }, self: string[],
): Record<string, string> {
  return { ...env, MAESTRO_LEASE_ID: String(row.id), MAESTRO_LEASE_PROOF: row.proof,
    MAESTRO_LEASE_NODE: self[0]!, MAESTRO_LEASE_MAIN: self[1]! };
}
