export type Tiers = { name: string; models: string[] }[];

/** Resolve one `models` entry against the tiers: `tier` or `tier/model`, split at the first `/` only when the prefix is a known tier. */
export function parseEntry(entry: string, tiers: Tiers): { tier: string; model?: string } | { error: string } {
  const slash = entry.indexOf("/");
  if (slash === -1) {
    if (!tiers.some((t) => t.name === entry)) return { error: `unknown tier ${entry}` };
    return { tier: entry };
  }
  const prefix = entry.slice(0, slash);
  const tier = tiers.find((t) => t.name === prefix);
  if (!tier) return { error: `unknown tier ${entry}` };
  const model = entry.slice(slash + 1);
  if (!tier.models.includes(model)) return { error: `unknown model ${model} on tier ${prefix}` };
  return { tier: prefix, model };
}

/** Expand entries to candidates in entry order, a bare tier giving all its models in tier order. */
export function expand(entries: string[], tiers: Tiers): { tier: string; model: string }[] {
  const out: { tier: string; model: string }[] = [];
  for (const entry of entries) {
    const parsed = parseEntry(entry, tiers);
    if ("error" in parsed) continue;
    if (parsed.model !== undefined) {
      out.push({ tier: parsed.tier, model: parsed.model });
      continue;
    }
    const tier = tiers.find((t) => t.name === parsed.tier)!;
    for (const model of tier.models) out.push({ tier: parsed.tier, model });
  }
  return out;
}
