import { openStore } from "../../src/store/sqlite.ts";
import { claimTask } from "../../src/tasks/tree.ts";

const store = openStore(process.argv[2]!);
const result = claimTask(store, { kind: "worker", runId: process.argv[3]! }, undefined, 2);
process.stdout.write(JSON.stringify("status" in result ? result : { id: result.id }));
store.close();
