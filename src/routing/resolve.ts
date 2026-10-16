import type { Config, Role, Tier } from "../config/schema.ts";

export class RoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoutingError";
  }
}

/** The requested tier, else the role's default, raised to the role's floor. */
export function resolve(cfg: Config, role: Role, requested?: string): Tier {
  const name = requested ?? role.default_tier;
  if (name === undefined) throw new RoutingError(`${role.name}: no tier given and no default; pass --tier`);
  if (name === "controller") throw new RoutingError("controller is not a routing tier");
  const rank = cfg.tiers.findIndex((t) => t.name === name);
  if (rank < 0) throw new RoutingError(`unknown tier ${name}`);
  const floorRank = role.floor === undefined ? -1 : cfg.tiers.findIndex((t) => t.name === role.floor);
  return cfg.tiers[Math.max(rank, floorRank)]!;
}
