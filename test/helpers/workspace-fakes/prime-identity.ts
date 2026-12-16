/** Fake for the "prime" start_work seam: which caller session recorded the identity first. */
export type PrimeIdentity = {
  recordedSessionId(): string | undefined;
  record(id: string): void;
  isPrime(callerSessionId: string | undefined): boolean;
};

export function createFakePrimeIdentity(recorded?: string): PrimeIdentity {
  let current = recorded;
  return {
    recordedSessionId: () => current,
    record: (id) => { current = id; },
    isPrime: (callerSessionId) => callerSessionId !== undefined && callerSessionId === current,
  };
}

/** Matching (prime) and non-matching (other) callers against one recorded identity. */
export function twoCallers(recorded = "session-prime"): { identity: PrimeIdentity; prime: { sessionId: string }; other: { sessionId: string } } {
  return {
    identity: createFakePrimeIdentity(recorded),
    prime: { sessionId: recorded },
    other: { sessionId: `${recorded}-other` },
  };
}
