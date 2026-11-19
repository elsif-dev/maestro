import type { Ctx } from "../../src/dispatch/launch.ts";
import { queueStatus, queueWait } from "../../src/queue/ops.ts";
import { renderQueueStatus } from "../../src/queue/render.ts";
import { openSignoffFixtures, type SignoffFrame } from "./f5-signoff-fixtures.ts";

const reviews: Array<[SignoffFrame, number]> = [
  ["green-progress", 481],
  ["batch-merged", 484],
  ["external-main-move", 482],
  ["member-bounced", 482],
  ["tree-mismatch", 482],
  ["non-green-bisect", 481],
];

const requestedFrame = process.argv[2];
const selected = requestedFrame === undefined
  ? reviews
  : reviews.filter(([frame]) => frame === requestedFrame);
if (selected.length === 0 || process.argv.length > 3) {
  throw new Error(`usage: node test/helpers/f5-signoff-render.ts [${reviews.map(([frame]) => frame).join("|")}]`);
}

const fixtures = openSignoffFixtures(selected[0]![0]);
try {
  for (let index = 0; index < selected.length; index++) {
    const [frame, pr] = selected[index]!;
    if (index > 0) fixtures.reset(frame);
    const ctx = {
      store: fixtures.store,
      now: () => Date.now(),
      env: {},
      mux: { name: "none" },
      cfg: { roles: { "merge-queue": { grants: { queue: true } } } },
    } as unknown as Ctx;
    const status = await queueStatus(ctx, { processAlive: async () => true });
    console.log(`\n=== ${frame}: status text ===\n${renderQueueStatus(status)}`);
    console.log(`${frame}: status JSON\n${JSON.stringify(status, null, 2)}`);
    console.log(`${frame}: wait JSON\n${JSON.stringify(await queueWait(ctx, { pr, for: 0 }), null, 2)}`);
  }
} finally {
  fixtures.close();
}
