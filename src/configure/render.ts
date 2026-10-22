import { createHash } from "node:crypto";
import type { Facts } from "./facts.ts";
import { RULES } from "./manifest.ts";

export const bodyHash = (body: string): string => createHash("sha256").update(body).digest("hex").slice(0, 8);

export function renderBlock(facts: Facts): { text: string; hash: string; ids: string[] } {
  const active = RULES.filter((rule) => rule.when(facts));
  const ids = active.map((rule) => rule.id);
  const body = `## Working with Maestro\n\n${active.map((rule) => `### ${rule.title}\n\n${rule.render(facts)}`).join("\n\n")}\n`;
  const hash = bodyHash(body);
  return { text: `<!-- maestro:begin v=${facts.version} h=${hash} rules=${ids.join(",")} (managed by /maestro:configure; edits inside are replaced) -->\n${body}<!-- maestro:end -->\n`, hash, ids };
}
