import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const QUEUE_PROCEDURE = fileURLToPath(new URL("../../plugin/skills/merge-queue/SKILL.md", import.meta.url));

export function readQueueProcedure(read = (path: string) => readFileSync(path, "utf8")): string {
  const source = read(QUEUE_PROCEDURE);
  return source.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n/, "").trim();
}
