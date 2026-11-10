/**
 * Planned API (src/lease/size.ts). `sizeExplicit` does not exist yet; this file's import fails
 * at load (ESM) until Task 3 lands it.
 *
 *   export type SizeReader = {
 *     widthFor(checkout: string, command: string): number | undefined;
 *     rssBytesFor(checkout: string, command: string): number | undefined;
 *   };
 *   export function sizeExplicit(command: string, checkout: string, reader: SizeReader): {
 *     width: number; rssBytes: number; commands: [{ kind: "explicit"; command: string }];
 *   };
 *
 * Normalizes `command` with F3's trim/collapse rule (same as sizePrefix). Throws an Error whose
 * message matches /empty command/i when the normalized command is empty. Uses `reader`'s
 * per-(checkout, command) width/RSS when defined, otherwise DEFAULT_LEASE_WIDTH/DEFAULT_LEASE_RSS_BYTES.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LEASE_RSS_BYTES, DEFAULT_LEASE_WIDTH, sizeExplicit, sizePrefix, type SizeReader } from "../../src/lease/size.ts";

const noHistory: SizeReader = { widthFor: () => undefined, rssBytesFor: () => undefined };

test("F5 S8 sizeExplicit normalizes the command and persists exactly one explicit entry", () => {
  const sized = sizeExplicit("  npm   run   build  ", "/checkout/a", noHistory);
  assert.deepEqual(sized.commands, [{ kind: "explicit", command: "npm run build" }]);
  assert.equal(sized.width, DEFAULT_LEASE_WIDTH);
  assert.equal(sized.rssBytes, DEFAULT_LEASE_RSS_BYTES);
});

test("F5 S8 sizeExplicit rejects an empty normalized command", () => {
  assert.throws(() => sizeExplicit("   ", "/checkout/a", noHistory), /empty command/i);
  assert.throws(() => sizeExplicit("", "/checkout/a", noHistory), /empty command/i);
});

test("F5 S9 sizeExplicit uses the per-checkout history reader when it has an answer, and the default otherwise", () => {
  const history: SizeReader = {
    widthFor: (checkout, command) => (checkout === "/checkout/a" && command === "npm run build" ? 3 : undefined),
    rssBytesFor: (checkout, command) => (checkout === "/checkout/a" && command === "npm run build" ? 2048 : undefined),
  };
  const sized = sizeExplicit("npm run build", "/checkout/a", history);
  assert.equal(sized.width, 3);
  assert.equal(sized.rssBytes, 2048);

  const otherCheckout = sizeExplicit("npm run build", "/checkout/b", history);
  assert.equal(otherCheckout.width, DEFAULT_LEASE_WIDTH);
  assert.equal(otherCheckout.rssBytes, DEFAULT_LEASE_RSS_BYTES);
});

test("F5 S8 sizePrefix's command kind type still rejects an explicit command", () => {
  // @ts-expect-error "explicit" is not a prefix command kind; sizeExplicit owns that path.
  sizePrefix([{ kind: "explicit", command: "x" }]);
});
