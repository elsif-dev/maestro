import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseDocument } from "yaml";
import type { GateEvents } from "../store/store.ts";
import { ClassificationError } from "../feature/check.ts";
import { applyBuiltins, loadBuiltins } from "./builtin.ts";
import { leaseCapacity } from "./home.ts";
import { expand } from "./candidates.ts";
import { findCheckouts } from "./checkout.ts";
import { FEATURE_REGISTRY, resolveFeatures, type DetectionFacts } from "./features.ts";
import { LOCAL_FILE, mergeConfig, versionMismatch } from "./merge.ts";
import { normalizeWeights } from "./pools.ts";
import {
  AUTO_APPROVE_STAGES,
  type AutoApproveStage,
  ConfigError,
  ConfigSchema,
  LocalConfigSchema,
  MERGE_QUEUE_ROLE,
  credentialEnvName,
  formatIssues,
  type Config,
  type Role,
  type Tier,
} from "./schema.ts";
import { repoFromRemote } from "../tracker/repo.ts";
import { git } from "../worktree/worktree.ts";

type Obj = Record<string, any>;
const COMMITTED = "config.yml";

/** The shared host's loopback control port; disabled requires an injected host client. */
export function serveHostControlPort(env: Record<string, string | undefined>): number {
  const raw = env.MAESTRO_SERVE_HOST_PORT;
  if (raw === undefined || raw === "") return 47991;
  if (raw === "disabled") return 0;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new ConfigError([`MAESTRO_SERVE_HOST_PORT must be a port from 1 to 65535 or disabled; got ${JSON.stringify(raw)}`]);
  return port;
}

/** Project-scoped event identity shared by opt-in observation and classification. */
export function projectStoreKey(mainCheckout: string): string {
  return realpathSync(mainCheckout);
}

function readYaml(path: string, file: string): { data?: Obj; errors: string[] } {
  const doc = parseDocument(readFileSync(path, "utf8"));
  if (doc.errors.length) {
    const e = doc.errors[0]!;
    const line = e.linePos?.[0]?.line;
    const msg = e.message.split("\n")[0]!.replace(/ at line \d+, column \d+:?$/, "");
    return { errors: [`${file}: not valid YAML: ${msg}${line ? ` (line ${line})` : ""}`] };
  }
  const data = doc.toJS({ maxAliasCount: 100 }) as unknown;
  if (data === null || data === undefined) return { data: {}, errors: [] };
  if (typeof data !== "object" || Array.isArray(data)) return { errors: [`${file}: top level must be a mapping`] };
  return { data: data as Obj, errors: [] };
}

function mtimeOf(path: string): number {
  try { return statSync(path).mtimeMs; } catch { return -1; }
}

/** Whether a file `cfg` was loaded from has changed, appeared or gone since; false without `sources`. */
export function configStale(cfg: Config): boolean {
  return Object.entries(cfg.sources ?? {}).some(([path, mtime]) => mtimeOf(path) !== mtime);
}

type PromptField = "prompt_file" | "prompt_append_file";
/** The `.maestro/` dir and repo root a role's prompt file resolves from. */
type PromptBase = (role: string, field: PromptField) => { dir: string; root: string };

/** prompt_file checks: relative to .maestro/, must stay inside the repo, must exist. */
function checkPromptFiles(data: Obj, base: PromptBase, fileFor: (role: string) => string): string[] {
  const out: string[] = [];
  for (const [name, role] of Object.entries((data.roles ?? {}) as Obj)) {
    for (const field of ["prompt_file", "prompt_append_file"] as const) {
      const pf = role?.[field];
      if (typeof pf !== "string" || pf === "") continue;
      const at = `${fileFor(name)}: roles.${name}.${field}`;
      const { dir, root } = base(name, field);
      const abs = resolve(dir, pf);
      const rel = relative(root, abs);
      if (isAbsolute(pf) || rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
        out.push(`${at}: must be relative and inside the repository`);
      } else if (!existsSync(abs) || !statSync(abs).isFile()) {
        out.push(`${at}: ${pf} not found`);
      }
    }
  }
  return out;
}

/** Which file introduced the value at `path` in the merged result. */
function attribute(path: PropertyKey[], merged: Obj, local: Obj | undefined): string {
  if (!local) return COMMITTED;
  const [head, key] = path;
  if (head === "open" || head === "reference_tier" || head === "multiplexer" || head === "issue_tracker" || head === "billing" || head === "weights" || head === "agents") {
    return local[head as string] !== undefined ? LOCAL_FILE : COMMITTED;
  }
  if (head === "workflow") return local.workflow && (key === undefined || Object.hasOwn(local.workflow, key)) ? LOCAL_FILE : COMMITTED;
  if (head === "features") return local.features && (key === undefined || Object.hasOwn(local.features, key)) ? LOCAL_FILE : COMMITTED;
  if (head === "tiers" && typeof key === "number") {
    const name = merged.tiers?.[key]?.name;
    return (local.tiers ?? []).some((t: Obj) => t.name === name) ? LOCAL_FILE : COMMITTED;
  }
  if (head === "roles" && typeof key === "string") {
    if (local.roles && key in local.roles) return LOCAL_FILE;
    const role = merged.roles?.[key];
    if ((path[2] === "default_tier" || path[2] === "weight") && role?.default_tier === undefined && typeof role?.weight === "string" &&
        Object.hasOwn(local.weights ?? {}, role.weight)) return LOCAL_FILE;
    return COMMITTED;
  }
  return COMMITTED;
}

function validate(data: Obj, file: string, local: Obj | undefined, base: PromptBase) {
  const parsed = ConfigSchema.safeParse(data);
  const errors: string[] = [];
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const f = file === COMMITTED ? COMMITTED : attribute(issue.path, data, local);
      errors.push(...formatIssues([issue], data, f));
    }
  }
  errors.push(...checkPromptFiles(data, base, (role) => (file === COMMITTED ? COMMITTED : attribute(["roles", role], data, local))));
  return { parsed: parsed.success ? parsed.data : undefined, errors };
}

/**
 * config.yml is committed, so its `env:` maps may not carry credentials (#379). Names that look
 * like one belong in config.local.yml or env_passthrough instead.
 */
function committedCredentialErrors(data: Obj): string[] {
  const errors: string[] = [];
  const check = (where: string, env: unknown) => {
    if (!env || typeof env !== "object" || Array.isArray(env)) return;
    for (const name of Object.keys(env)) {
      if (credentialEnvName(name)) {
        errors.push(`${COMMITTED}: ${where}.env.${name}: ${name} looks like a credential; set it in config.local.yml or list it in env_passthrough, never in the committed config.yml`);
      }
    }
  };
  if (Array.isArray(data.tiers)) for (const t of data.tiers as Obj[]) if (t && typeof t === "object") check(`tiers.${String(t.name)}`, t.env);
  if (data.roles && typeof data.roles === "object") for (const [name, r] of Object.entries(data.roles as Obj)) if (r && typeof r === "object") check(`roles.${name}`, (r as Obj).env);
  return errors;
}

/** Read only the historical opt-in field; old prompts and roles are not current config inputs. */
export function parseCommittedAutoApprove(text: string): AutoApproveStage[] {
  const document = parseDocument(text);
  if (document.errors.length) throw new ConfigError([`${COMMITTED}: not valid YAML: ${document.errors[0]!.message}`]);
  const value = document.toJS({ maxAliasCount: 100 }) as unknown;
  if (value !== null && value !== undefined && (typeof value !== "object" || Array.isArray(value)))
    throw new ClassificationError(`${COMMITTED}: top level must be a mapping`);
  const config = value && typeof value === "object" ? value as Obj : {};
  if (Object.hasOwn(config, "workflow") &&
      (!config.workflow || typeof config.workflow !== "object" || Array.isArray(config.workflow)))
    throw new ClassificationError(`${COMMITTED}: workflow must be a mapping`);
  const workflow = config.workflow === undefined ? {} : config.workflow as Obj;
  const autoApproveSchema = ConfigSchema.shape.workflow.unwrap().shape.auto_approve;
  const parsed = autoApproveSchema.safeParse(workflow.auto_approve);
  if (!parsed.success)
    throw new ConfigError([`${COMMITTED}: workflow.auto_approve: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`]);
  return parsed.data;
}

/**
 * MAESTRO_PORTS_RANGE ("lo-hi") replaces the default `ports.range` when config.yml sets none, so
 * a test run can keep its ports apart from live worktree servers on the same machine (#142).
 */
function defaultPortRange(data: Obj, value: string | undefined): void {
  if (value === undefined || value === "") return;
  const match = /^(\d+)-(\d+)$/.exec(value.trim());
  if (!match) throw new ConfigError([`MAESTRO_PORTS_RANGE must be lo-hi, e.g. 10000-19999; got ${JSON.stringify(value)}`]);
  const ports = data.ports;
  if (ports !== undefined && (typeof ports !== "object" || ports === null || Array.isArray(ports))) return;
  if (ports?.range !== undefined) return;
  const [lo, hi] = [Number(match[1]), Number(match[2])];
  const block = typeof ports?.block === "number" && ports.block > 0 ? ports.block : 10;
  if (lo < 1024 || lo >= hi || hi > 65535) throw new ConfigError([`MAESTRO_PORTS_RANGE ${value}: range must satisfy 1024 <= lo < hi <= 65535`]);
  if ((hi - lo + 1) % block !== 0) throw new ConfigError([`MAESTRO_PORTS_RANGE ${value}: range size must be a multiple of block (${block})`]);
  data.ports = { ...ports, range: [lo, hi] };
}

export type DetectionCache = { repo: string; detected: boolean; note: string; checked_at: number };

export function mergeQueueDetectCachePath(mainCheckout: string): string {
  return join(mainCheckout, ".maestro", "merge-queue-detect.json");
}

/** `git`/`execFileSync` want a plain string env; config loads carry `process.env`-shaped ones. */
export function toStringEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
}

/**
 * The same rule as `pr/repo.ts`'s `resolveRepo` (the configured repo, else `origin`'s remote),
 * but never throws: shared so the detection cache's key and `configureCheck`'s probe target
 * always agree. A missing repo and a missing/unreadable `origin` remote both mean "no detection".
 */
export function mergeQueueDetectionRepo(issueTracker: Config["issue_tracker"], mainCheckout: string, env: Record<string, string | undefined>): string | undefined {
  if (issueTracker?.kind === "github" && issueTracker.repo) return issueTracker.repo;
  try {
    return repoFromRemote(git(mainCheckout, toStringEnv(env), "remote", "get-url", "origin")) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Reads the gitignored detection cache (`configureCheck` writes it); a mismatched repo or unreadable file means no detection. */
function readMergeQueueDetectionFacts(mainCheckout: string, repo: string | undefined): DetectionFacts {
  if (!repo) return {};
  try {
    const raw = JSON.parse(readFileSync(mergeQueueDetectCachePath(mainCheckout), "utf8")) as Partial<DetectionCache>;
    if (raw.repo !== repo || typeof raw.detected !== "boolean") return {};
    return raw.detected ? { merge_queue: { value: false, note: String(raw.note ?? "") } } : {};
  } catch {
    return {};
  }
}

export function loadConfig(cwd: string, env: Record<string, string | undefined> = process.env): Config {
  const capacity = leaseCapacity(env.MAESTRO_LEASE_CAPACITY);
  const { main: mainCheckout, toplevel } = findCheckouts(cwd);
  // State (store, runs, config.local.yml) lives in the main checkout. The committed config.yml
  // and its prompt files come from the checkout holding `cwd`, so a branch's config takes
  // effect in its own worktree before it merges; without one there, use the main checkout's.
  const dir = join(mainCheckout, ".maestro");
  const ownDir = join(toplevel, ".maestro");
  const [srcDir, srcRoot] = existsSync(join(ownDir, COMMITTED)) ? [ownDir, toplevel] : [dir, mainCheckout];
  const committedPath = join(srcDir, COMMITTED);
  // Every file this load reads, or would read if it appeared, with its mtime beforehand (#387).
  const sources: Record<string, number> = {};
  const note = (path: string): string => { sources[path] = mtimeOf(path); return path; };
  note(join(ownDir, COMMITTED));
  // Prompt files named in config.local.yml resolve from the main checkout, beside it.
  let local: Obj | undefined;
  const promptBase: PromptBase = (role, field) =>
    local?.roles?.[role]?.[field] !== undefined ? { dir, root: mainCheckout } : { dir: srcDir, root: srcRoot };
  if (!existsSync(committedPath)) throw new ConfigError([".maestro/config.yml is missing; create .maestro/config.yml; see docs/setup.md"]);

  const base = readYaml(note(committedPath), COMMITTED);
  if (!base.data) throw new ConfigError(base.errors);
  defaultPortRange(base.data, process.env.MAESTRO_PORTS_RANGE);
  const builtins = loadBuiltins();
  const committed = applyBuiltins(base.data, builtins, () => COMMITTED);
  if (committed.errors.length) throw new ConfigError(committed.errors);
  const first = validate(committed.data, COMMITTED, undefined, promptBase);
  first.errors.push(...committedCredentialErrors(base.data));
  if (first.errors.length) throw new ConfigError(first.errors);

  let final = first.parsed!;
  const localPath = note(join(dir, LOCAL_FILE));
  if (existsSync(localPath)) {
    const loc = readYaml(localPath, LOCAL_FILE);
    if (!loc.data) throw new ConfigError(loc.errors);
    const shape = LocalConfigSchema.safeParse(loc.data);
    const errors: string[] = shape.success ? [] : formatIssues(shape.error.issues, loc.data, LOCAL_FILE);
    if (!shape.success) {
      const mismatch = versionMismatch(base.data, loc.data);
      if (mismatch) errors.push(mismatch);
    } else {
      local = loc.data;
      const { merged, errors: mergeErrors } = mergeConfig(base.data, loc.data);
      errors.push(...mergeErrors);
      if (errors.length === 0) {
        const layered = applyBuiltins(merged, builtins, (path) => attribute(path, merged, loc.data));
        errors.push(...layered.errors);
        const second = validate(layered.data, LOCAL_FILE, loc.data, promptBase);
        errors.push(...second.errors);
        if (second.parsed) final = second.parsed;
      }
    }
    if (errors.length) throw new ConfigError(errors);
  }

  const tiers: Tier[] = final.tiers.map((t) => {
    const tier: Tier = { name: t.name, runtime: t.runtime, models: t.models, context: t.context };
    if (t.health !== undefined) tier.health = t.health;
    if (t.price !== undefined) tier.price = t.price;
    if (t.env !== undefined && Object.keys(t.env).length) tier.env = t.env;
    return tier;
  });
  const weights = normalizeWeights(final.weights, tiers.map((t) => t.name));
  const order = new Map(tiers.map((t, i) => [t.name, i]));
  const roles: Record<string, Role> = {};
  for (const [name, r] of Object.entries(final.roles)) {
    const prompt = r.prompt_file !== undefined ? readFileSync(note(resolve(promptBase(name, "prompt_file").dir, r.prompt_file)), "utf8") : r.prompt!;
    const append = r.prompt_append_file !== undefined ? readFileSync(note(resolve(promptBase(name, "prompt_append_file").dir, r.prompt_append_file)), "utf8") : r.prompt_append;
    const role: Role = { name, description: r.description, access: r.access, grants: r.grants, worktree: r.worktree, prompt: append === undefined ? prompt : `${prompt}\n\n${append}` };
    if (r.floor !== undefined) role.floor = r.floor;
    if (r.prepare?.length) role.prepare = r.prepare;
    if (r.env !== undefined && Object.keys(r.env).length) role.env = r.env;
    if (r.weight !== undefined) role.weight = r.weight;
    if (r.default_tier !== undefined) {
      role.default_tier = r.default_tier;
    } else if (r.weight !== undefined && weights[r.weight] !== undefined) {
      role.pool = weights[r.weight];
    }
    // A default_tier role is normally fixed and needs no candidate list. merge-queue is
    // the one exception: pick()/after() enforce its sonnet/opus allowlist from candidates
    // even though it also has a default_tier for its first, un-escalated pick.
    if (r.models !== undefined && (r.default_tier === undefined || name === MERGE_QUEUE_ROLE)) {
      role.models = r.models;
      role.candidates = expand(r.models, tiers);
    } else if (role.pool !== undefined) {
      const floorRank = role.floor !== undefined ? order.get(role.floor) : undefined;
      const atOrAboveFloor = floorRank === undefined ? role.pool : role.pool.filter((n) => (order.get(n) ?? -1) >= floorRank);
      role.candidates = expand(atOrAboveFloor.length > 0 ? atOrAboveFloor : [role.floor!], tiers);
    }
    roles[name] = role;
  }
  const committedFeatures = (committed.data.features ?? {}) as Partial<Record<string, boolean>>;
  const localFeatures = (local?.features ?? {}) as Partial<Record<string, boolean>>;
  const detectionRepo = mergeQueueDetectionRepo(final.issue_tracker, mainCheckout, env);
  const facts = readMergeQueueDetectionFacts(mainCheckout, detectionRepo);
  const features = resolveFeatures(FEATURE_REGISTRY, committedFeatures, localFeatures, facts);
  const featureFlags = Object.fromEntries(features.map((f) => [f.name, f.value]));
  const cfg: Config = {
    version: 1,
    open: final.open,
    multiplexer: final.multiplexer,
    serve_tab: final.serve_tab,
    pr: final.pr,
    merge_queue: final.merge_queue,
    services: final.services,
    ports: final.ports,
    docs_paths: final.docs_paths.includes(".maestro/docs/**") ? final.docs_paths : [...final.docs_paths, ".maestro/docs/**"],
    worktree_links: final.worktree_links,
    env_passthrough: final.env_passthrough,
    default_timeout_min: final.default_timeout_min,
    tiers,
    weights,
    roles,
    workflow: final.workflow,
    features,
    featureFlags,
    codexHome: process.env.CODEX_HOME || (homedir() ? join(homedir(), ".codex") : undefined),
    mainCheckout,
    dir,
    configSource: committedPath,
    sources,
  };
  if (final.lease_max_wait_s !== undefined) cfg.lease_max_wait_s = final.lease_max_wait_s;
  if (capacity !== undefined) cfg.leaseCapacity = capacity;
  if (final.reference_tier !== undefined) cfg.reference_tier = final.reference_tier;
  if (final.issue_tracker !== undefined) cfg.issue_tracker = final.issue_tracker;
  if (final.billing !== undefined) cfg.billing = final.billing;
  if (final.agents !== undefined) cfg.agents = final.agents;
  return cfg;
}

const OPT_IN_CONFIG_PATH = ".maestro/config.yml";

/**
 * Post-validation observer: appends a project-scoped `opt_in_load` gate event the first time an
 * already validated config lists a stage, using the injected store and clock. Separate from
 * `loadConfig`, which stays pure; callers that gate on uncommitted opt-in must invoke this
 * explicitly before using it.
 */
export function observeAutoApproveLoad(config: Config, store: { gateEvents: GateEvents }, now: () => number, env: Record<string, string | undefined> = process.env): void {
  try {
    const key = projectStoreKey(config.mainCheckout);
    const source = config.configSource ?? join(config.dir, "config.yml");
    const digest = createHash("sha256").update(readFileSync(source)).digest("hex");
    const gitOptions = { encoding: "utf8" as const, env, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
    const gitRoot = execFileSync("git", ["-C", dirname(source), "rev-parse", "--show-toplevel"], gitOptions).trim();
    const committedPath = relative(gitRoot, source);
    if (committedPath === ".." || committedPath.startsWith(`..${sep}`) || isAbsolute(committedPath))
      throw new Error(`config source ${source} is outside its repository`);
    let committedStages: unknown[] = [];
    try {
      const committedText = execFileSync("git", ["-C", gitRoot, "show", `HEAD:${committedPath}`], gitOptions);
      const committedDoc = parseDocument(committedText);
      if (committedDoc.errors.length) throw new Error(`invalid committed ${COMMITTED}: ${committedDoc.errors[0]!.message}`);
      const committed = committedDoc.toJS() as Obj | null;
      committedStages = Array.isArray(committed?.workflow?.auto_approve) ? committed.workflow.auto_approve : [];
    } catch (error) {
      const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr) : "";
      if (!/path .* (?:does not exist in 'HEAD'|exists on disk, but not in 'HEAD')/.test(stderr)) throw error;
    }
    for (const stage of AUTO_APPROVE_STAGES) {
      if (!config.workflow.auto_approve.includes(stage) || committedStages.includes(stage)) continue;
      store.gateEvents.appendOnce({
        key, stage, path: OPT_IN_CONFIG_PATH, version: 1, type: "opt_in_load",
        unique_key: `opt-in-load:${stage}`, at: now(), data: { source, digest },
      });
    }
  } catch (error) {
    throw new ClassificationError(error instanceof Error ? error.message : String(error));
  }
}
