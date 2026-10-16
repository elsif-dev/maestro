// Runs one attempt in its own process so a test can signal the runner.
import { openStore } from "../../src/store/sqlite.ts";
import { runAttempt } from "../../src/runner/run.ts";

const [dbPath, runId, n] = process.argv.slice(2);
const code = await runAttempt({ store: openStore(dbPath), runId, n: Number(n), now: Date.now });
process.exit(code === 0 ? 0 : 1);
