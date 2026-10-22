import type { Config } from "../config/schema.ts";

export type Facts = {
  version: string;
  tracker: "github" | "none";
  services: string[];
  multiplexer: Config["multiplexer"];
  roles: string[];
  modelRotation: boolean;
  billingModes: string[];
  testCommand: string;
  signoffUrl?: string;
  pr: Config["pr"];
};

export function factsFor(cfg: Config, version: string): Facts {
  return {
    version,
    tracker: cfg.issue_tracker?.kind ?? "github",
    services: Object.keys(cfg.services).sort(),
    multiplexer: cfg.multiplexer,
    roles: Object.keys(cfg.roles).sort(),
    modelRotation: Object.values(cfg.roles).some((role) => !!role.models?.length),
    billingModes: Object.values((cfg.billing ?? {}) as Record<string, { mode?: string }>).map((b) => b.mode).filter((mode): mode is string => !!mode),
    testCommand: cfg.workflow.test_command,
    signoffUrl: cfg.workflow.signoff_url,
    pr: cfg.pr,
  };
}
