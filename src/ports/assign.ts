import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { PortConflictError, type PortRow } from "../store/store.ts";
import { git, namedWorktreePath } from "../worktree/worktree.ts";
import { ensureExcluded, envVar, writeEnvFile } from "./envfile.ts";
import { fetchBlocked } from "./blocked.ts";
import { netProbe } from "./probe.ts";

export type PortsResult = { branch: string; path: string; ports: Record<string, number>; env_file: string };

export function firstBlock(branch: string, blockCount: number): number {
  return createHash("sha256").update(branch, "utf8").digest().readUInt32BE(0) % blockCount;
}

function serviceNames(ctx: Ctx, requested: string[]): string[] {
  const names = [...new Set([...Object.keys(ctx.cfg.services), ...requested])];
  const vars = new Set<string>();
  for (const name of names) {
    if (!/^[a-z][a-z0-9_-]*$/.test(name)) throw new UsageError(`invalid service name ${name}`);
    const variable = envVar(name);
    if (vars.has(variable)) throw new UsageError(`duplicate service env var ${variable}`);
    vars.add(variable);
  }
  return names;
}

function result(ctx: Ctx, path: string, branch: string, rows: PortRow[]): PortsResult {
  const ports = Object.fromEntries(rows.map((row) => [row.service, row.port]));
  ensureExcluded(path, ctx.env);
  return { branch, path, ports, env_file: writeEnvFile(path, ports) };
}

export async function assignPorts(ctx: Ctx, o: { path: string; branch: string; services?: string[] }): Promise<PortsResult> {
  const names = serviceNames(ctx, o.services ?? []);
  if (realpathSync(o.path) === realpathSync(ctx.cfg.mainCheckout)) {
    const rows = names.map((service) => {
      const port = ctx.cfg.services[service];
      if (port === undefined) throw new UsageError(`service ${service} has no default port; add it to services in .maestro/config.yml`);
      return { branch: o.branch, service, port };
    });
    return result(ctx, o.path, o.branch, rows);
  }

  const [lo, hi] = ctx.cfg.ports.range;
  const block = ctx.cfg.ports.block;
  const count = (hi - lo + 1) / block;
  const probe = ctx.ports ?? netProbe;

  for (let retry = 0; retry < 3; retry++) {
    const existing = ctx.store.ports.list(o.branch);
    if (existing.length) {
      const base = Math.min(...existing.map((row) => row.port));
      const held = new Set(ctx.store.ports.list().map((row) => row.port));
      const known = new Set(existing.map((row) => row.service));
      const fresh: PortRow[] = [];
      for (const service of names) {
        if (known.has(service)) continue;
        let chosen: number | undefined;
        for (let offset = 0; offset < block; offset++) {
          const port = base + offset;
          if (held.has(port) || fetchBlocked(port) || !(await probe.isFree(port))) continue;
          chosen = port;
          break;
        }
        if (chosen === undefined) throw new UsageError(`port block for ${o.branch} is full (${block} ports)`);
        held.add(chosen);
        fresh.push({ branch: o.branch, service, port: chosen });
      }
      try {
        ctx.store.tx(() => {
          const live = ctx.store.ports.list();
          if (fresh.some((row) => live.some((other) => other.port === row.port || (other.branch === row.branch && other.service === row.service)))) {
            throw new PortConflictError(fresh[0]!.port);
          }
          ctx.store.ports.insert(fresh, ctx.now());
        });
        return result(ctx, o.path, o.branch, ctx.store.ports.list(o.branch));
      } catch (error) {
        if (error instanceof PortConflictError) continue;
        throw error;
      }
    }

    if (names.length === 0) return result(ctx, o.path, o.branch, []);
    if (names.length > block) throw new UsageError(`port block for ${o.branch} is full (${block} ports)`);
    let raced = false;
    for (let step = 0; step < count; step++) {
      const index = (firstBlock(o.branch, count) + step) % count;
      const base = lo + index * block;
      if (names.some((_, offset) => fetchBlocked(base + offset))) continue;
      const occupied = ctx.store.ports.list().some((row) => row.port >= base && row.port < base + block);
      if (occupied) continue;
      const rows = names.map((service, offset) => ({ branch: o.branch, service, port: base + offset }));
      let free = true;
      for (const row of rows) {
        if (!(await probe.isFree(row.port))) { free = false; break; }
      }
      if (!free) continue;
      try {
        ctx.store.tx(() => {
          const live = ctx.store.ports.list();
          if (live.some((row) => row.port >= base && row.port < base + block)) throw new PortConflictError(base);
          ctx.store.ports.insert(rows, ctx.now());
        });
        return result(ctx, o.path, o.branch, ctx.store.ports.list(o.branch));
      } catch (error) {
        if (!(error instanceof PortConflictError)) throw error;
        raced = true;
        break;
      }
    }
    if (!raced) throw new UsageError(`no free port block in ${lo}-${hi}`);
  }
  throw new UsageError(`no free port block in ${lo}-${hi}`);
}

export async function portsFor(ctx: Ctx, o: { cwd: string; branch?: string; services?: string[] }): Promise<PortsResult> {
  if (o.branch === undefined) {
    const path = git(o.cwd, ctx.env, "rev-parse", "--show-toplevel");
    const branch = git(path, ctx.env, "branch", "--show-current");
    return assignPorts(ctx, { path, branch, services: o.services });
  }
  const main = ctx.cfg.mainCheckout;
  const mainBranch = git(main, ctx.env, "branch", "--show-current");
  if (o.branch === mainBranch) return assignPorts(ctx, { path: main, branch: o.branch, services: o.services });
  const path = namedWorktreePath(main, o.branch);
  try {
    if (realpathSync(git(path, ctx.env, "rev-parse", "--show-toplevel")) !== realpathSync(path) ||
      git(path, ctx.env, "branch", "--show-current") !== o.branch) {
      throw new UsageError(`no worktree for branch ${o.branch}`);
    }
  } catch {
    throw new UsageError(`no worktree for branch ${o.branch}`);
  }
  return assignPorts(ctx, { path, branch: o.branch, services: o.services });
}
