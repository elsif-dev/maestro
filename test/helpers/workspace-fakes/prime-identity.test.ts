import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePrimeIdentity, twoCallers } from "./prime-identity.ts";

test("isPrime is false until recorded, true for the matching id, and never true for undefined", () => {
  const identity = createFakePrimeIdentity();
  assert.equal(identity.recordedSessionId(), undefined);
  assert.equal(identity.isPrime("session-1"), false);
  assert.equal(identity.isPrime(undefined), false);

  identity.record("session-1");
  assert.equal(identity.recordedSessionId(), "session-1");
  assert.equal(identity.isPrime("session-1"), true);
  assert.equal(identity.isPrime("session-2"), false);
  assert.equal(identity.isPrime(undefined), false);
});

test("createFakePrimeIdentity accepts a pre-recorded id", () => {
  const identity = createFakePrimeIdentity("session-pre");
  assert.equal(identity.recordedSessionId(), "session-pre");
  assert.equal(identity.isPrime("session-pre"), true);
});

test("twoCallers gives a matching prime and a non-matching other against one recorded identity", () => {
  const { identity, prime, other } = twoCallers();
  assert.equal(identity.isPrime(prime.sessionId), true);
  assert.equal(identity.isPrime(other.sessionId), false);
  assert.notEqual(prime.sessionId, other.sessionId);
});
