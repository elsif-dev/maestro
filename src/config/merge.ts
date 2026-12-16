import type { Config } from "./schema.ts";

export const LOCAL_FILE = "config.local.yml";

type Obj = Record<string, any>;

export function tierIndex(cfg: Pick<Config, "tiers">, name: string): number {
  return cfg.tiers.findIndex((t) => t.name === name);
}

/** `env:` in config.local.yml adds to and overrides config.yml's map key by key instead of replacing it (#379). */
function mergedEnv(base: unknown, patch: unknown): Obj {
  if (patch === undefined || !base || typeof base !== "object" || !patch || typeof patch !== "object") return {};
  return { env: { ...(base as Obj), ...structuredClone(patch as Obj) } };
}

export function versionMismatch(base: Obj, local: Obj): string | undefined {
  if (local.version === undefined || local.version === base.version) return undefined;
  return `${LOCAL_FILE}: version: ${String(local.version)} does not match config.yml's ${String(base.version)}`;
}

/**
 * Merge the (already shape-validated) local overlay onto the committed
 * config. Pure: neither input is mutated. Returns the merged plain object
 * and any placement errors, formatted `config.local.yml: <path>: <message>`.
 */
export function mergeConfig(base: Obj, local: Obj): { merged: Obj; errors: string[] } {
  const errors: string[] = [];
  const err = (path: string, msg: string) => errors.push(`${LOCAL_FILE}: ${path}: ${msg}`);
  const merged: Obj = structuredClone(base);

  const mismatch = versionMismatch(base, local);
  if (mismatch) errors.push(mismatch);
  if (local.open !== undefined) merged.open = local.open;
  if (local.reference_tier !== undefined) merged.reference_tier = local.reference_tier;
  if (local.multiplexer !== undefined) merged.multiplexer = local.multiplexer;
  if (local.serve_tab !== undefined) merged.serve_tab = local.serve_tab;
  if (local.issue_tracker !== undefined) merged.issue_tracker = structuredClone(local.issue_tracker);
  if (local.billing !== undefined) merged.billing = structuredClone(local.billing);
  if (local.workflow !== undefined) merged.workflow = { ...(merged.workflow ?? {}), ...structuredClone(local.workflow) };
  if (local.features !== undefined) merged.features = { ...(merged.features ?? {}), ...structuredClone(local.features) };
  if (local.weights !== undefined) merged.weights = { ...(merged.weights ?? {}), ...structuredClone(local.weights) };
  if (local.agents !== undefined) merged.agents = structuredClone(local.agents);
  if (local.lease_max_wait_s !== undefined) merged.lease_max_wait_s = local.lease_max_wait_s;

  const tiers: Obj[] = Array.isArray(merged.tiers) ? merged.tiers : [];
  for (const raw of (local.tiers ?? []) as Obj[]) {
    const { name, after, before, ...fields } = structuredClone(raw);
    const at = tiers.findIndex((t) => t.name === name);
    if (at >= 0) {
      if (after !== undefined || before !== undefined) {
        err(`tiers.${name}`, "after/before can't move a tier config.yml already places; remove it to override fields");
        continue;
      }
      tiers[at] = { ...tiers[at], ...fields, ...mergedEnv(tiers[at]?.env, fields.env) };
      continue;
    }
    if (after !== undefined && before !== undefined) {
      err(`tiers.${name}`, "give after or before, not both");
      continue;
    }
    if (fields.runtime === undefined || fields.models === undefined || fields.context === undefined) {
      err(`tiers.${name}`, "a new tier needs runtime, models and context");
      continue;
    }
    const anchor = after ?? before;
    let index = tiers.length;
    if (anchor !== undefined) {
      const ai = tiers.findIndex((t) => t.name === anchor);
      if (ai < 0) {
        err(`tiers.${name}`, `${after !== undefined ? "after" : "before"}: unknown tier ${anchor}`);
        continue;
      }
      index = after !== undefined ? ai + 1 : ai;
    }
    tiers.splice(index, 0, { name, ...fields });
  }
  merged.tiers = tiers;

  if (local.roles) {
    const roles: Obj = { ...(merged.roles ?? {}) };
    for (const [name, patch] of Object.entries(local.roles as Obj)) {
      const next: Obj = { ...(roles[name] ?? {}), ...structuredClone(patch), ...mergedEnv(roles[name]?.env, (patch as Obj).env) };
      if (roles[name]) {
        if ("prompt" in patch && !("prompt_file" in patch)) delete next.prompt_file;
        if ("prompt_file" in patch && !("prompt" in patch)) delete next.prompt;
        if ("prompt_append" in patch && !("prompt_append_file" in patch)) delete next.prompt_append_file;
        if ("prompt_append_file" in patch && !("prompt_append" in patch)) delete next.prompt_append;
      }
      roles[name] = next;
    }
    merged.roles = roles;
  }
  return { merged, errors };
}
