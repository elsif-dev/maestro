import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const outputDir = process.argv[2] ?? "dist";
mkdirSync(outputDir, { recursive: true });
const path = join(outputDir, "build-stamp.json");
const random = randomBytes(8).toString("hex");
const temp = `${path}.${process.pid}.${random}.tmp`;
const id = `${new Date().toISOString()}-${random}`;
writeFileSync(temp, JSON.stringify({ id }));
renameSync(temp, path);
