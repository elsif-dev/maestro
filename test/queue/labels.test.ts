import assert from "node:assert/strict";
import { test } from "node:test";
import { mirror, reconcile, QUEUED, ON_DECK, type LabelClient } from "../../src/queue/labels.ts";
import type { QueueEntry } from "../../src/store/store.ts";

function recordingClient(fail = false, initialLabels: string[] = []) {
  const calls: unknown[][] = [];
  const currentLabels = [...initialLabels];
  const client: LabelClient = {
    async ensureLabel(...args) { calls.push(["ensureLabel", ...args]); if (fail) throw new Error("denied\nsecond line"); },
    async addLabels(...args) { calls.push(["addLabels", ...args]); if (fail) throw new Error("denied\nsecond line"); currentLabels.push(...args[1].filter(name => !currentLabels.includes(name))); },
    async removeLabel(...args) { calls.push(["removeLabel", ...args]); if (fail) throw new Error("denied\nsecond line"); currentLabels.splice(0, currentLabels.length, ...currentLabels.filter(label => label !== args[1])); },
    async labels(...args) { calls.push(["labels", ...args]); if (fail) throw new Error("denied\nsecond line"); return [...currentLabels]; },
  };
  return { client, calls };
}

function entry(pr: number, state: QueueEntry["state"]): QueueEntry {
  return { id: pr, pr, branch: "feat", worktree: "/tmp/feat", report_to: "session", enqueued_at: 1, state, updated_at: 1 };
}

test("queued adds merge-queue", async () => {
  const { client, calls } = recordingClient();
  assert.deepEqual(await mirror(client, 3, "queued"), []);
  assert.deepEqual(calls.filter(c => c[0] === "addLabels"), [["addLabels", 3, [QUEUED]]]);
});

test("queued after on-deck removes on-deck", async () => {
  const { client, calls } = recordingClient(false, [QUEUED, ON_DECK]);
  assert.deepEqual(await mirror(client, 3, "queued"), []);
  assert.deepEqual(calls.filter(c => c[0] === "removeLabel"), [["removeLabel", 3, ON_DECK]]);
});

test("integrating adds on-deck", async () => {
  const { client, calls } = recordingClient();
  assert.deepEqual(await mirror(client, 4, "integrating"), []);
  assert.deepEqual(calls.filter(c => c[0] === "addLabels"), [["addLabels", 4, [QUEUED, ON_DECK]]]);
});

test("testing with no labels adds both", async () => {
  const { client, calls } = recordingClient();
  assert.deepEqual(await mirror(client, 4, "testing"), []);
  assert.deepEqual(calls.filter(c => c[0] === "addLabels"), [["addLabels", 4, [QUEUED, ON_DECK]]]);
});

test("mirror makes no calls when labels already match", async () => {
  const { client, calls } = recordingClient(false, [QUEUED, ON_DECK]);
  assert.deepEqual(await mirror(client, 4, "testing"), []);
  assert.deepEqual(calls, [["labels", 4]]);
});

test("merged removes only on-deck", async () => {
  const { client, calls } = recordingClient(false, [QUEUED, ON_DECK]);
  await mirror(client, 5, "merged");
  assert.deepEqual(calls.filter(c => c[0] === "removeLabel"), [["removeLabel", 5, ON_DECK]]);
});

test("bounced removes both", async () => {
  const { client, calls } = recordingClient(false, [QUEUED, ON_DECK]);
  await mirror(client, 6, "bounced");
  assert.deepEqual(calls.filter(c => c[0] === "removeLabel"), [["removeLabel", 6, QUEUED], ["removeLabel", 6, ON_DECK]]);
});

test("F14 solo label survives queue state changes", async () => {
  const solo = "merge-queue:solo";
  const queuedClient = recordingClient(false, [solo, QUEUED, ON_DECK]);
  await mirror(queuedClient.client, 60, "queued");
  assert.deepEqual(queuedClient.calls.filter(call => call[0] === "removeLabel"), [["removeLabel", 60, ON_DECK]]);
  assert.equal(queuedClient.calls.some(call => call.flat().includes(solo)), false);
  assert.deepEqual(await queuedClient.client.labels(60), [solo, QUEUED]);

  const terminalClient = recordingClient(false, [solo, QUEUED, ON_DECK]);
  await mirror(terminalClient.client, 61, "dequeued");
  assert.deepEqual(terminalClient.calls.filter(call => call[0] === "removeLabel"), [
    ["removeLabel", 61, QUEUED], ["removeLabel", 61, ON_DECK],
  ]);
  assert.equal(terminalClient.calls.some(call => call.flat().includes(solo)), false);
  assert.deepEqual(await terminalClient.client.labels(61), [solo]);
});

test("a throwing client yields warnings, not an error", async () => {
  const { client } = recordingClient(true);
  assert.deepEqual(await mirror(client, 7, "queued"), [
    "label merge-queue on #7: denied", "label merge-queue on #7: denied", "label merge-queue on #7: denied", "label merge-queue:on-deck on #7: denied",
  ]);
});

test("reconcile strips labels from a PR with no open entry", async () => {
  const { client, calls } = recordingClient();
  assert.deepEqual(await reconcile(client, [entry(8, "queued")], [8, 9]), []);
  assert.deepEqual(calls.filter(c => c[0] === "removeLabel"), [["removeLabel", 9, QUEUED], ["removeLabel", 9, ON_DECK]]);
});

test("F2 S4 mirror and reconcile preserve merge-queue:solo", async () => {
  const solo = "merge-queue:solo";
  const mirrorClient = recordingClient(false, [solo, QUEUED, ON_DECK]);
  await mirror(mirrorClient.client, 50, "integrating");
  assert.equal(mirrorClient.calls.some(call => call.slice(1).includes(solo)), false);
  assert.ok((await mirrorClient.client.labels(50)).includes(solo));

  const reconcileClient = recordingClient(false, [solo, QUEUED, ON_DECK]);
  await reconcile(reconcileClient.client, [entry(51, "integrating")], [51]);
  assert.equal(reconcileClient.calls.some(call => call.slice(1).includes(solo)), false);
  assert.ok((await reconcileClient.client.labels(51)).includes(solo));

  const staleClient = recordingClient(false, [solo, QUEUED, ON_DECK]);
  await reconcile(staleClient.client, [], [52]);
  assert.deepEqual(staleClient.calls.filter(call => call[0] === "removeLabel"), [
    ["removeLabel", 52, "merge-queue"], ["removeLabel", 52, "merge-queue:on-deck"],
  ]);
  assert.ok((await staleClient.client.labels(52)).includes(solo));
});
