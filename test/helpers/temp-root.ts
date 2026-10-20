import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), `maestro-test-${process.pid}-`));
process.env.TMPDIR = root;

process.on("exit", () => {
  rmSync(root, { recursive: true, force: true });
});
