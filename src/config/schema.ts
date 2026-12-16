import { z } from "zod";
import type { MuxName } from "../mux/mux.ts";
import { expand, parseEntry } from "./candidates.ts";
import type { FeatureResolution } from "./features.ts";
import { normalizeWeights } from "./pools.ts";

/** `"watch"` is the internal `_pr-poll` runtime: reserved, never selectable via config (see `RUNTIMES`). */
export type Runtime = "claude" | "codex" | "opencode" | "grok" | "watch";
export type Price = {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cache_write_1h?: number;
};
export type Tier = {
  name: string;
  runtime: Runtime;
  models: string[];
  context: number;
  health?: string;
  price?: Price;
  /** Extra worker env for this tier (#379); a role's `env` overrides it key by key. */
  env?: Record<string, string>;
};
/** `host_commands` are Bash patterns that need host services such as a localhost database. */
export type Grants = { network: boolean; writable: string[]; hooks: boolean; issues: boolean; host_commands?: string[]; queue?: boolean; signoff?: boolean };
/** The only role name `buildAttempt()` mints the `queue` token scope and Claude sandbox profile for. */
export const MERGE_QUEUE_ROLE = "merge-queue";
export type Candidate = { tier: string; model: string };
export type Role = {
  name: string;
  description: string;
  access: "read" | "docs" | "write";
  grants: Grants;
  floor?: string;
  default_tier?: string;
  pool?: string[];
  weight?: Weight;
  models?: string[];
  candidates?: Candidate[];
  worktree: boolean;
  /** Host-side commands run in the run's cwd before each attempt's worker starts. */
  prepare?: string[];
  /** Extra worker env for this role (#379); overrides the tier's `env` key by key. */
  env?: Record<string, string>;
  prompt: string;
};
export type PrConfig = { max_rounds: number; rerun_cap: number; max_passes: number; interval_s: number; appear_s: number; stuck_s: number; user_facing_paths: string[] };
export type MergeQueueConfig = { batch_size: number; eta_fallback_s: number };
export type Access = Role["access"];
export type Config = {
  version: 1;
  open: boolean;
  reference_tier?: string;
  multiplexer: MuxName;
  serve_tab: boolean;
  issue_tracker?: { kind: "github"; repo?: string } | { kind: "none" };
  pr: PrConfig;
  merge_queue: MergeQueueConfig;
  services: Record<string, number>;
  ports: { range: [number, number]; block: number };
  docs_paths: string[];
  worktree_links: string[];
  env_passthrough: string[];
  default_timeout_min: number;
  lease_max_wait_s?: number;
  leaseCapacity?: number;
  tiers: Tier[];
  weights: Partial<Record<Weight, string[]>>;
  agents?: string[];
  roles: Record<string, Role>;
  billing?: unknown;
  workflow: { test_command: string; setup_command?: string; signoff_url?: string; lease_hook: "deny" | "grant"; auto_approve: AutoApproveStage[] };
  codexHome?: string;
  mainCheckout: string;
  dir: string;
  configSource?: string;
  /** Files the load read (config, local config, role prompts) and their mtimes then; -1 when absent. */
  sources?: Record<string, number>;
  /** `resolveFeatures`'s output, in registry order; `features_list`/`maestro features` read this. */
  features: FeatureResolution[];
  /** `Object.fromEntries(features.map(f => [f.name, f.value]))`, for call sites that just need a boolean. */
  featureFlags: Record<string, boolean>;
};

export class ConfigError extends Error {
  messages: string[];
  constructor(messages: string[]) {
    super(messages.join("\n"));
    this.name = "ConfigError";
    this.messages = messages;
  }
}

export const RUNTIMES = ["claude", "codex", "opencode", "grok"] as const;
export const ACCESS = ["read", "docs", "write"] as const;
export const WEIGHTS = ["light", "standard", "heavy"] as const;
export type Weight = (typeof WEIGHTS)[number];
export const AUTO_APPROVE_STAGES = ["hld", "qa-plan", "plan"] as const;
export type AutoApproveStage = (typeof AUTO_APPROVE_STAGES)[number];
export const NAME_RE = /^[a-z][a-z0-9-]*$/;

export function envVar(service: string): string {
  return `${service.toUpperCase().replaceAll("-", "_")}_PORT`;
}

const NAME_MSG = "must match [a-z][a-z0-9-]*";
const Name = z.string().regex(NAME_RE, NAME_MSG);
const RATE_MSG = "must be a number >= 0";
const Rate = z.number(RATE_MSG).nonnegative(RATE_MSG);
const CTX_MSG = "must be a positive integer (tokens)";
const RelPath = z
  .string()
  .refine(
    (p) => !p.startsWith("/") && !/^[a-zA-Z]:/.test(p) && !p.split(/[\\/]/).includes(".."),
    "must be a relative path inside the repository",
  );

const RuntimeEnum = z.enum(RUNTIMES, {
  error: (i) => `unknown runtime ${String(i.input)}; known: ${RUNTIMES.join(", ")}`,
});
const AccessEnum = z.enum(ACCESS, {
  error: (i) => `unknown access ${String(i.input)}; known: ${ACCESS.join(", ")}`,
});

const PriceSchema = z.strictObject({
  input: Rate,
  output: Rate,
  cache_read: Rate,
  cache_write: Rate,
  cache_write_1h: Rate.optional(),
});

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * Worker env names `env:` may never set: Maestro's own variables, the variables each runtime and
 * its sandbox read for config or credentials, and the loader and shell hooks that would let a
 * value run code before the sandbox applies (#379).
 */
const RESERVED_ENV_PREFIXES = ["MAESTRO_", "CLAUDE_", "ANTHROPIC_", "CODEX_", "OPENAI_", "OPENCODE_", "GROK_", "XAI_", "LD_", "DYLD_", "GIT_CONFIG", "NPM_CONFIG_"];
const RESERVED_ENV_NAMES = new Set([
  "PATH", "HOME", "USER", "SHELL", "TERM", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
  "TMPDIR", "IS_SANDBOX", "NODE_OPTIONS", "NODE_PATH", "BASH_ENV", "ENV", "PROMPT_COMMAND", "IFS", "SHELLOPTS", "BASHOPTS",
  "ZDOTDIR", "ZSHENV", "INPUTRC", "PS0", "PS4",
  "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME", "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "GIT_DIR", "GIT_WORK_TREE", "GIT_EXEC_PATH", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "SSH_ASKPASS", "SSH_AUTH_SOCK",
]);
/** Names that look like credentials: refused in the committed config.yml, allowed in config.local.yml. */
const CREDENTIAL_ENV_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH)/i;

export function reservedEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return RESERVED_ENV_NAMES.has(upper) || RESERVED_ENV_PREFIXES.some((p) => upper.startsWith(p));
}
export function credentialEnvName(name: string): boolean {
  return CREDENTIAL_ENV_RE.test(name);
}

const ENV_VALUE_MSG = "must be a string, number or boolean";
const EnvMap = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()], { error: ENV_VALUE_MSG }).transform(String))
  .superRefine((env, ctx) => {
    for (const [name, value] of Object.entries(env)) {
      if (!ENV_NAME_RE.test(name)) ctx.addIssue({ code: "custom", path: [name], message: `${name} must match [A-Za-z_][A-Za-z0-9_]*` });
      else if (reservedEnvName(name)) ctx.addIssue({ code: "custom", path: [name], message: `${name} is reserved: env may not set Maestro, runtime, sandbox or loader variables` });
      if (value.includes("\0")) ctx.addIssue({ code: "custom", path: [name], message: "must not contain a NUL byte" });
    }
  });

const TierName = Name.refine((n) => n !== "controller", 'name "controller" is reserved')
  .refine((n) => n !== "watch", "tier name watch is reserved");

const MODELS_MSG = "must list at least one model";
const TierBody = {
  runtime: RuntimeEnum,
  models: z.array(z.string().min(1, MODELS_MSG), MODELS_MSG).min(1, MODELS_MSG),
  context: z.number(CTX_MSG).int(CTX_MSG).positive(CTX_MSG),
  health: z.url({ protocol: /^https?$/, error: "must be an http(s) URL" }).optional(),
  price: PriceSchema.optional(),
  env: EnvMap.optional(),
};

export const TierSchema = z.strictObject({ name: TierName, ...TierBody }).superRefine((t, ctx) => {
  const seen = new Set<string>();
  for (const m of t.models ?? []) {
    if (seen.has(m)) ctx.addIssue({ code: "custom", path: ["models"], message: `duplicate model ${m}` });
    seen.add(m);
  }
});

const BOOL_MSG = "must be true or false";
const GrantsSchema = z.strictObject({
  network: z.boolean(BOOL_MSG).default(false),
  writable: z.array(RelPath).default([]),
  hooks: z.boolean(BOOL_MSG).default(false), // Kept for config compatibility; Codex hooks are always enabled.
  issues: z.boolean(BOOL_MSG).default(false),
  host_commands: z.array(z.string().trim().regex(/^[^()\n]+$/, 'must be a command pattern such as "mix test *"')).optional(),
  queue: z.boolean(BOOL_MSG).optional(),
  signoff: z.boolean(BOOL_MSG).optional(),
});

export const RoleObject = z.strictObject({
  description: z.string().min(1, "missing"),
  access: AccessEnum,
  grants: GrantsSchema.default({ network: false, writable: [], hooks: false, issues: false }),
  floor: Name.optional(),
  default_tier: Name.optional(),
  weight: z.enum(WEIGHTS).optional(),
  models: z.array(z.string().min(1)).min(1, MODELS_MSG).optional(),
  prompt: z.string().trim().min(1, "is empty").optional(),
  prompt_file: z.string().min(1).optional(),
  prompt_append: z.string().trim().min(1, "is empty").optional(),
  prompt_append_file: z.string().min(1).optional(),
  worktree: z.boolean(BOOL_MSG).default(false),
  prepare: z.array(z.string().trim().min(1, "is empty")).optional(),
  env: EnvMap.optional(),
});

export const RoleSchema = RoleObject.superRefine((r, ctx) => {
  if ((r.prompt !== undefined) === (r.prompt_file !== undefined)) {
    ctx.addIssue({
      code: "custom",
      message: r.prompt !== undefined ? "give prompt or prompt_file, not both" : "missing prompt or prompt_file",
    });
  }
  if (r.prompt_append !== undefined && r.prompt_append_file !== undefined) {
    ctx.addIssue({ code: "custom", path: ["prompt_append"], message: "give prompt_append or prompt_append_file, not both" });
  }
  if (r.access === "read" && r.grants.writable.length) {
    ctx.addIssue({ code: "custom", path: ["grants", "writable"], message: "only applies to docs or write access" });
  }
  if (r.access === "read" && r.worktree) {
    ctx.addIssue({ code: "custom", path: ["worktree"], message: "only applies to docs or write access" });
  }
  // prepare runs on the host outside the sandbox, so a read role cannot have it.
  if (r.access === "read" && r.prepare?.length) {
    ctx.addIssue({ code: "custom", path: ["prepare"], message: "only applies to docs or write access" });
  }
  if (r.grants.host_commands?.length) {
    if (r.access === "read") ctx.addIssue({ code: "custom", path: ["grants", "host_commands"], message: "only applies to docs or write access" });
    else if (!r.grants.network) ctx.addIssue({ code: "custom", path: ["grants", "host_commands"], message: "needs network: true" });
  }
});

export const BillingSchema = z.record(
  z.string(),
  z.strictObject({
    mode: z.enum(["api", "subscription"], { error: "must be api or subscription" }),
    plan: z.string().optional(),
    fee: Rate.optional(),
    as_of: z.union([z.iso.date(), z.date()]).optional(),
    budget: z.strictObject({ tokens: z.number().positive(), window: z.enum(["5h", "7d"]) }).optional(),
  }),
);

const Multiplexer = z.enum(["cmux", "herdr", "none"], {
  error: (i) => `unknown multiplexer ${String(i.input)}; known: cmux, herdr, none`,
});
const IssueTracker = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("github"),
    repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "must be owner/name").optional(),
  }),
  z.strictObject({ kind: z.literal("none") }),
], {
  error: (i) => `unknown issue tracker ${String((i.input as { kind?: unknown })?.kind)}; known: github, none`,
});
const RoleKey = z.string().regex(NAME_RE, `name ${NAME_MSG}`);
const Workflow = z.strictObject({
  test_command: z.string().trim().min(1, "must be a non-empty string").default("npm test"),
  setup_command: z.string().trim().min(1, "must be a non-empty string").optional(),
  signoff_url: z.string().refine((url) => url.startsWith("http://") || url.startsWith("https://"), "must start with http:// or https://").optional(),
  lease_hook: z.enum(["deny", "grant"], { error: "must be deny or grant" }).default("deny"),
  auto_approve: z.array(z.string()).default([]).superRefine((names, ctx) => {
    names.forEach((name, index) => {
      if (!AUTO_APPROVE_STAGES.includes(name as AutoApproveStage)) {
        ctx.addIssue({
          code: "custom",
          path: [index],
          message: `"${name}" is not an auto-approvable stage (${AUTO_APPROVE_STAGES.join(", ")})`,
        });
      }
    });
  }).transform((names) => {
    const seen = new Set<string>();
    const out: AutoApproveStage[] = [];
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      out.push(name as AutoApproveStage);
    }
    return out;
  }),
});

const unique = (arr: string[]) => new Set(arr).size === arr.length;
const Pool = z.union([Name, z.array(Name).min(1, "must list at least one tier").refine(unique, "must not repeat a tier")]);
const WeightsSchema = z.strictObject({
  light: Pool.optional(),
  standard: Pool.optional(),
  heavy: Pool.optional(),
});
const TIMEOUT_MSG = "must be a positive integer (minutes)";
const PR_COUNT_MSG = "must be a positive integer";
const PrNumber = z.number(PR_COUNT_MSG).int(PR_COUNT_MSG).positive(PR_COUNT_MSG);
const PrConfigSchema = z.strictObject({
  max_rounds: PrNumber.default(3),
  rerun_cap: PrNumber.default(1),
  max_passes: PrNumber.default(3),
  interval_s: PrNumber.default(30),
  appear_s: PrNumber.default(600),
  stuck_s: PrNumber.default(1800),
  user_facing_paths: z.array(z.string().min(1)).default([]),
}).default({ max_rounds: 3, rerun_cap: 1, max_passes: 3, interval_s: 30, appear_s: 600, stuck_s: 1800, user_facing_paths: [] });
const BATCH_SIZE_MSG = "must be an integer from 1 to 8";
const ETA_FALLBACK_MSG = "must be a positive integer (seconds)";
const MergeQueueConfigSchema = z.strictObject({
  // The live drain claims up to this many entries from the batchable FIFO prefix.
  batch_size: z.number(BATCH_SIZE_MSG).int(BATCH_SIZE_MSG).min(1, BATCH_SIZE_MSG).max(8, BATCH_SIZE_MSG).default(4),
  eta_fallback_s: z.number(ETA_FALLBACK_MSG).int(ETA_FALLBACK_MSG).min(1, ETA_FALLBACK_MSG).default(1080),
}).default({ batch_size: 4, eta_fallback_s: 1080 });
const PortNumber = z.number("must be a port number").int("must be an integer port").min(1, "port must be between 1 and 65535").max(65535, "port must be between 1 and 65535");
const FeaturesSchema = z.strictObject({
  merge_queue: z.boolean(BOOL_MSG).optional(),
  auto_merge: z.boolean(BOOL_MSG).optional(),
});

/** The `ports.range` used when config.yml sets none and MAESTRO_PORTS_RANGE is unset. */
export const DEFAULT_PORT_RANGE: [number, number] = [20000, 29999];

export const ConfigSchema = z
  .strictObject({
    version: z.literal(1, { error: (i) => `unsupported version ${String(i.input)}; this maestro reads 1` }),
    open: z.boolean(BOOL_MSG).default(true),
    reference_tier: Name.optional(),
    multiplexer: Multiplexer.default("none"),
    serve_tab: z.boolean(BOOL_MSG).default(true),
    issue_tracker: IssueTracker.optional(),
    pr: PrConfigSchema,
    merge_queue: MergeQueueConfigSchema,
    services: z.record(z.string(), PortNumber).default({}),
    ports: z.strictObject({
      range: z.tuple([z.number().int(), z.number().int()]).default(DEFAULT_PORT_RANGE),
      block: z.number().int().positive().default(10),
    }).default({ range: DEFAULT_PORT_RANGE, block: 10 }),
    docs_paths: z.array(z.string()).default(["docs/**", "**/*.md"]),
    worktree_links: z.array(RelPath).default([]),
    env_passthrough: z.array(z.string()).default([]),
    default_timeout_min: z.number(TIMEOUT_MSG).int(TIMEOUT_MSG).positive(TIMEOUT_MSG).default(60),
    lease_max_wait_s: z.number().int().positive().optional(),
    tiers: z.array(TierSchema).min(1, "must list at least one tier"),
    weights: WeightsSchema.optional(),
    agents: z.array(Name).optional(),
    roles: z.record(RoleKey, RoleSchema).default({}),
    billing: BillingSchema.optional(),
    workflow: Workflow.default(() => ({ test_command: "npm test", lease_hook: "deny" as const, auto_approve: [] })),
    features: FeaturesSchema.optional(),
  })
  .superRefine((c, ctx) => {
    const [lo, hi] = c.ports.range;
    if (lo < 1024 || lo >= hi || hi > 65535) {
      ctx.addIssue({ code: "custom", path: ["ports", "range"], message: "range must satisfy 1024 <= lo < hi <= 65535" });
    }
    if ((hi - lo + 1) % c.ports.block !== 0) {
      ctx.addIssue({ code: "custom", path: ["ports", "range"], message: "range size must be a multiple of block" });
    }
    if (Object.keys(c.services).length > c.ports.block) {
      ctx.addIssue({ code: "custom", path: ["services"], message: "service count exceeds ports block size" });
    }
    const vars = new Set<string>();
    for (const name of Object.keys(c.services)) {
      if (!/^[a-z][a-z0-9_-]*$/.test(name)) {
        ctx.addIssue({ code: "custom", path: ["services", name], message: "invalid service name; must match [a-z][a-z0-9_-]*" });
      }
      const variable = envVar(name);
      if (vars.has(variable)) ctx.addIssue({ code: "custom", path: ["services"], message: `duplicate env var ${variable}` });
      vars.add(variable);
    }
    for (const [name, role] of Object.entries(c.roles)) {
      if (name === MERGE_QUEUE_ROLE && role.prepare?.length) {
        ctx.addIssue({ code: "custom", path: ["roles", name, "prepare"], message: "the merge-queue session is never leased" });
      }
    }
    const order = new Map<string, number>();
    c.tiers.forEach((t, i) => {
      if (order.has(t.name)) ctx.addIssue({ code: "custom", path: ["tiers", i, "name"], message: `duplicate tier ${t.name}` });
      else order.set(t.name, i);
    });
    const ref = (path: (string | number)[], t?: string) => {
      if (t && !order.has(t)) ctx.addIssue({ code: "custom", path, message: `unknown tier ${t}` });
    };
    ref(["reference_tier"], c.reference_tier);
    for (const weight of WEIGHTS) {
      const v = c.weights?.[weight];
      if (v === undefined) continue;
      if (Array.isArray(v)) v.forEach((name, i) => ref(["weights", weight, i], name));
      else ref(["weights", weight], v);
    }
    if (c.reference_tier && order.has(c.reference_tier) && !c.tiers[order.get(c.reference_tier)!]?.price) {
      ctx.addIssue({ code: "custom", path: ["reference_tier"], message: `tier ${c.reference_tier} has no price` });
    }
    const pools = normalizeWeights(c.weights, c.tiers.map((t) => t.name));
    for (const [name, r] of Object.entries(c.roles)) {
      ref(["roles", name, "floor"], r.floor);
      ref(["roles", name, "default_tier"], r.default_tier);
      if (r.models !== undefined) {
        const tiersForModels = c.tiers.map((t) => ({ name: t.name, models: t.models }));
        const seen = new Set<string>();
        r.models.forEach((entry, i) => {
          const parsed = parseEntry(entry, tiersForModels);
          if ("error" in parsed) {
            ctx.addIssue({ code: "custom", path: ["roles", name, "models", i], message: parsed.error });
            return;
          }
          for (const { tier, model } of expand([entry], tiersForModels)) {
            const key = `${tier}/${model}`;
            if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["roles", name, "models"], message: `duplicate model ${key}` });
            seen.add(key);
          }
        });
      }
      if (r.default_tier !== undefined) {
        if (r.floor && order.has(r.floor) && order.has(r.default_tier) && order.get(r.default_tier)! < order.get(r.floor)!) {
          ctx.addIssue({ code: "custom", path: ["roles", name, "default_tier"], message: `${r.default_tier} is below its floor ${r.floor}` });
        }
        continue;
      }
      if (r.models !== undefined || r.weight === undefined || !r.floor || !order.has(r.floor)) continue;
      const pool = pools[r.weight];
      if (!pool) continue;
      const floorRank = order.get(r.floor)!;
      const known = pool.filter((t) => order.has(t));
      const entirelyBelow = known.length > 0 && known.every((t) => order.get(t)! < floorRank);
      if (entirelyBelow) {
        ctx.addIssue({
          code: "custom",
          path: ["roles", name, "weight"],
          message: `${r.weight} pool (from weights.${r.weight}) is entirely below its floor ${r.floor}`,
        });
      }
    }
  });

export const LocalTierSchema = z.strictObject({
  name: TierName,
  ...z.object(TierBody).partial().shape,
  after: Name.optional(),
  before: Name.optional(),
});

export const LocalConfigSchema = z.strictObject({
  version: z.any().optional(),
  open: z.boolean().optional(),
  reference_tier: Name.optional(),
  multiplexer: Multiplexer.optional(),
  serve_tab: z.boolean(BOOL_MSG).optional(),
  issue_tracker: IssueTracker.optional(),
  tiers: z.array(LocalTierSchema).optional(),
  weights: WeightsSchema.optional(),
  agents: z.array(Name).optional(),
  roles: z.record(RoleKey, RoleObject.partial()).optional(),
  billing: BillingSchema.optional(),
  workflow: Workflow.partial().optional(),
  features: FeaturesSchema.partial().optional(),
  lease_max_wait_s: z.number().int().positive().optional(),
});

type Path = PropertyKey[];

function getAt(data: unknown, path: Path): unknown {
  let cur: any = data;
  for (const k of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = cur[k as any];
  }
  return cur;
}

/** `tiers.<name>.x` when the tier has a valid name, else `tiers[i].x`. */
export function renderPath(path: Path, data: unknown): string {
  let out = "";
  for (let i = 0; i < path.length; i++) {
    const k = path[i]!;
    if (typeof k !== "number") {
      out += out ? `.${String(k)}` : String(k);
      continue;
    }
    const name = path[i - 1] === "tiers" ? getAt(data, [...path.slice(0, i + 1), "name"]) : undefined;
    if (path[i - 1] === "tiers" && path[i + 1] !== "name" && typeof name === "string" && NAME_RE.test(name)) {
      out += `.${name}`;
    } else out += `[${k}]`;
  }
  return out;
}

/** Map zod issues to `<file>: <path>: <message>` strings. */
export function formatIssues(issues: z.core.$ZodIssue[], data: unknown, file: string): string[] {
  const out: string[] = [];
  const emit = (path: Path, msg: string) => {
    const p = renderPath(path, data);
    out.push(p ? `${file}: ${p}: ${msg}` : `${file}: ${msg}`);
  };
  for (const issue of issues) {
    const path = issue.path;
    const last = path[path.length - 1];
    if (issue.code === "unrecognized_keys") {
      for (const k of issue.keys) {
        if (k === "model" && path[path.length - 2] === "tiers") {
          const v = getAt(data, [...path, "model"]);
          emit([...path, "model"], `not supported; use models: [${typeof v === "string" ? v : "<m>"}]`);
        } else emit(path, `unknown key ${k}`);
      }
      continue;
    }
    const val = getAt(data, path);
    if (val === undefined && issue.code !== "custom") {
      if (path[path.length - 2] === "price" && typeof last === "string") emit(path.slice(0, -1), `missing key ${last}`);
      else emit(path, "missing");
      continue;
    }
    if (issue.code === "invalid_type" && last === "price") {
      emit(path, "must be a mapping of input, output, cache_read, cache_write[, cache_write_1h]");
    } else if (issue.code === "invalid_type" && path.length === 0) {
      out.push(`${file}: top level must be a mapping`);
    } else if (issue.code === "invalid_type") {
      emit(path, /^Invalid input/.test(issue.message) ? `must be ${issue.expected}` : issue.message);
    } else if (issue.code === "invalid_value" && last === "version") {
      emit(path, `unsupported version ${String(val)}; this maestro reads 1`);
    } else emit(path, issue.message);
  }
  return out;
}
