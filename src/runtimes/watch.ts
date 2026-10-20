import type { Price } from "../costs/price.ts";
import type { Command, CommandSpec, Parsed, RuntimeAdapter, Tokens } from "./runtime.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);

const ZERO: Tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

/** The tier name recorded on a `pr-watch` run's attempt; never a config tier (reserved, see `TierName`). */
export const WATCH_TIER = "watch";
/** The watch tier's built-in price: zero, so a `pr-watch` run's cost is 0, not unknown. */
export const WATCH_PRICE: Price = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

/** The `_pr-poll` CLI command, run as a worker: its brief is `JSON.stringify({ argv })`. */
export const watch: RuntimeAdapter = {
  name: WATCH_TIER,
  promptCountsTowardContext: false,

  command(spec: CommandSpec): Command {
    const { argv } = JSON.parse(spec.brief) as { argv: string[] };
    return { argv: [spec.inbox!.node, spec.inbox!.main, "_pr-poll", ...argv], env: {} };
  },

  parse(jsonl: string): Parsed {
    let verdict: Json | undefined;
    for (const line of jsonl.split("\n")) {
      if (!line.trim()) continue;
      let ev: unknown;
      try {
        ev = JSON.parse(line);
      } catch {
        continue; // truncated or corrupt line
      }
      const o = obj(ev);
      if (o?.type === "verdict") verdict = o;
    }
    if (!verdict) return { isError: true, result: "watch ended without a verdict", tokens: ZERO };
    const { type: _type, ...report } = verdict;
    return { isError: verdict.verdict === "error", result: JSON.stringify(report), tokens: ZERO, model: "gh" };
  },

  view(event: unknown): string[] {
    const ev = obj(event);
    if (!ev) return [];
    if (ev.type === "tick") return [`checks: ${ev.pass} pass, ${ev.fail} fail, ${ev.pending} pending`];
    if (ev.type === "verdict") return [`verdict: ${ev.verdict}`];
    return [];
  },

  canProvide(): boolean {
    return true;
  },

  weakerConfinement(): string | null {
    return null;
  },

  grantWarning(): string | null {
    return null;
  },
};
