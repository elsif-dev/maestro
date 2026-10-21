import assert from "node:assert/strict";
import { after, test } from "node:test";
import { openStore } from "../../src/store/sqlite.ts";
import { AnnotationInput, enqueue, takeQueued } from "../../src/ux/annotations.ts";
import { followLine, follow } from "../../src/ux/follow.ts";
import { UxError } from "../../src/ux/paths.ts";

const stores: Array<{ store: ReturnType<typeof openStore>; root: string }> = [];
after(() => stores.forEach(({ store }) => store.close()));

function temp() {
  const d = `/tmp/maestro-follow-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return d;
}

function input(over: Record<string, unknown> = {}) {
  return {
    client_id: "client-1",
    slug: "review",
    kind: "element",
    url: "/page",
    title: "Page",
    viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
    target: { selector: "#thing", snippet: "Thing", box: { x: 1, y: 2, w: 3, h: 4 } },
    text: "Please adjust this",
    ...over,
  };
}

test("followLine formats the line with seq, url, and truncated first line of text", () => {
  const annotation = {
    id: "a_abcdef",
    seq: 12,
    state: "queued" as const,
    slug: "review",
    url: "/settings/profile",
    kind: "element" as const,
    title: "Settings",
    viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
    target: { selector: "#save", snippet: "Save", box: { x: 10, y: 20, w: 50, h: 30 } },
    text: "Save button is misaligned",
    reply: null,
    created_at: 1000,
  };
  const line = followLine(annotation);
  assert.equal(line, 'ux annotation #12 queued on /settings/profile: "Save button is misaligned" (call ux_annotations)');
});

test("followLine truncates text to first line and 120 chars", () => {
  const annotation = {
    id: "a_abcdef",
    seq: 5,
    state: "queued" as const,
    slug: "review",
    url: "/page",
    kind: "element" as const,
    title: "Page",
    viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
    target: { selector: "#thing", snippet: "Thing", box: { x: 1, y: 2, w: 3, h: 4 } },
    text: "First line of text\nSecond line should be ignored",
    reply: null,
    created_at: 1000,
  };
  const line = followLine(annotation);
  assert.equal(line, 'ux annotation #5 queued on /page: "First line of text" (call ux_annotations)');
});

test("followLine truncates long first line to 120 chars", () => {
  const longText = "x".repeat(150);
  const annotation = {
    id: "a_abcdef",
    seq: 7,
    state: "queued" as const,
    slug: "review",
    url: "/page",
    kind: "element" as const,
    title: "Page",
    viewport: { w: 800, h: 600, dpr: 1, scrollX: 0, scrollY: 0 },
    target: { selector: "#thing", snippet: "Thing", box: { x: 1, y: 2, w: 3, h: 4 } },
    text: longText,
    reply: null,
    created_at: 1000,
  };
  const line = followLine(annotation);
  // "ux annotation #7 queued on /page: " = 35 chars
  // 120 chars of text
  // '" (call ux_annotations)' = 23 chars
  // Total = 178
  assert.equal(line.length, 35 + 120 + 23);
  assert.equal(line.slice(-23), '" (call ux_annotations)');
  assert.ok(line.startsWith('ux annotation #7 queued on /page: "'));
  assert.equal(line.slice('ux annotation #7 queued on /page: "'.length, 'ux annotation #7 queued on /page: "'.length + 120), "x".repeat(120));
});

test("follow prints backlog then new queued rows, stops on signal abort", async () => {
  const root = temp();
  const store = openStore(":memory:");
  stores.push({ store, root });

  const checkout = "/checkout";
  const slug = "review";
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);

  // Create some queued annotations
  enqueue({ store, root, checkout, input: AnnotationInput.parse(input({ client_id: "c1" })), now: 1000 });
  enqueue({ store, root, checkout, input: AnnotationInput.parse(input({ client_id: "c2", text: "second" })), now: 2000 });
  enqueue({ store, root, checkout, input: AnnotationInput.parse(input({ client_id: "c3", text: "third" })), now: 3000 });

  let resolveFollow: (value: void) => void;
  const followPromise = new Promise<void>((resolve) => { resolveFollow = resolve; });

  const controller = new AbortController();
  const signal = controller.signal;

  let pollCount = 0;
  follow({
    store,
    checkout,
    slug,
    write,
    pollMs: 50,
    signal,
    sleep: async (ms) => {
      pollCount++;
      await new Promise((r) => setTimeout(r, ms));
    },
  }).then(resolveFollow);

  // Wait for the first poll to process the backlog
  await new Promise((r) => setTimeout(r, 200));

  // Should have printed 3 backlog lines
  assert.equal(lines.length, 3);
  assert.match(lines[0], /ux annotation #1 queued on \/page: "Please adjust this"/);
  assert.match(lines[1], /ux annotation #2 queued on \/page: "second"/);
  assert.match(lines[2], /ux annotation #3 queued on \/page: "third"/);

  // Now add a new annotation
  enqueue({ store, root, checkout, input: AnnotationInput.parse(input({ client_id: "c4", text: "fourth" })), now: 4000 });

  // Wait for the next poll to pick it up
  await new Promise((r) => setTimeout(r, 200));

  // Should have printed the new one
  assert.equal(lines.length, 4);
  assert.match(lines[3], /ux annotation #4 queued on \/page: "fourth"/);

  // Now abort
  controller.abort();
  await followPromise;

  // After abort, no more lines should be added - pollCount varies but should be at least 3
  assert.ok(pollCount >= 3);
});

test("follow does not print delivered or addressed rows", async () => {
  const root = temp();
  const store = openStore(":memory:");
  stores.push({ store, root });

  const checkout = "/checkout";
  const slug = "review";
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);

  // Create annotations
  const a1 = enqueue({ store, root, checkout, input: AnnotationInput.parse(input({ client_id: "c1" })), now: 1000 });
  const a2 = enqueue({ store, root, checkout, input: AnnotationInput.parse(input({ client_id: "c2" })), now: 2000 });

  // Take them to delivered state
  takeQueued({ store, checkout, now: 3000 });

  let resolveFollow: (value: void) => void;
  const followPromise = new Promise<void>((resolve) => { resolveFollow = resolve; });

  const controller = new AbortController();
  const signal = controller.signal;

  follow({
    store,
    checkout,
    slug,
    write,
    pollMs: 50,
    signal,
    sleep: async (ms) => {
      await new Promise((r) => setTimeout(r, ms));
    },
  }).then(resolveFollow);

  await new Promise((r) => setTimeout(r, 200));

  // Should not print anything since they are delivered
  assert.equal(lines.length, 0);

  controller.abort();
  await followPromise;
});

test("follow filters by slug", async () => {
  const root = temp();
  const store = openStore(":memory:");
  stores.push({ store, root });

  const checkout = "/checkout";
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);

  // Create annotations for two slugs
  enqueue({ store, root, checkout, input: AnnotationInput.parse(input({ client_id: "c1", slug: "review1" })), now: 1000 });
  enqueue({ store, root, checkout, input: AnnotationInput.parse(input({ client_id: "c2", slug: "review2" })), now: 2000 });

  let resolveFollow: (value: void) => void;
  const followPromise = new Promise<void>((resolve) => { resolveFollow = resolve; });

  const controller = new AbortController();
  const signal = controller.signal;

  follow({
    store,
    checkout,
    slug: "review1",
    write,
    pollMs: 50,
    signal,
    sleep: async (ms) => {
      await new Promise((r) => setTimeout(r, ms));
    },
  }).then(resolveFollow);

  await new Promise((r) => setTimeout(r, 200));

  // Should only print review1 (1 annotation)
  assert.equal(lines.length, 1);
  // Both have same URL, but only review1's annotation should appear
  assert.match(lines[0], /ux annotation #1 queued on \/page/);

  controller.abort();
  await followPromise;
});