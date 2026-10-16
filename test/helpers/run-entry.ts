// Stands in for `miestro _run <run>/<n>` until the CLI exists (Task 11).
// argv: [node, this file, "_run", "<run>/<n>"]. The store is found from the cwd, as the CLI will.
import { join } from "node:path";
import { findMainCheckout } from "../../src/config/checkout.ts";
import { runAttempt } from "../../src/runner/run.ts";
import { openStore } from "../../src/store/sqlite.ts";

const spec = process.argv[3] ?? "";
const slash = spec.lastIndexOf("/");
const runId = spec.slice(0, slash);
const n = Number(spec.slice(slash + 1));
const store = openStore(join(findMainCheckout(process.cwd()), ".miestro", "miestro.db"));
const code = await runAttempt({ store, runId, n, now: Date.now, view: process.stdout });
process.exit(code === 0 ? 0 : 1);
