import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import { isValidGitMarker } from "./git-marker.ts";
import { detectStackRecipe } from "./recipe.ts";
import { parseExistingServiceEntries, type StackRecipe } from "./schema.ts";
import type { DependencyEdge, DetectedService, DetectResult, OrderConflict } from "./types.ts";

function serviceName(servicePath: string): string {
  return servicePath.split("/").pop()!;
}

function readPackageJson(dir: string): Record<string, unknown> | undefined {
  const path = join(dir, "package.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function detectServices(workspaceRoot: string): DetectedService[] {
  const servicesDir = join(workspaceRoot, "services");
  if (!existsSync(servicesDir)) return [];

  if (lstatSync(servicesDir).isSymbolicLink()) {
    throw new Error(`Refusing a symbolic link services directory: ${servicesDir}`);
  }
  const realServicesDir = realpathSync(servicesDir);
  const expectedServicesDir = join(realpathSync(workspaceRoot), "services");
  if (realServicesDir !== expectedServicesDir) {
    throw new Error(`Refusing a symbolic link services directory: ${servicesDir}`);
  }

  const services: DetectedService[] = [];
  for (const child of readdirSync(servicesDir, { withFileTypes: true })) {
    if (!child.isDirectory()) continue;
    const childDir = join(servicesDir, child.name);
    if (!isValidGitMarker(join(childDir, ".git"))) continue;
    services.push({
      path: `services/${child.name}`,
      configured: existsSync(join(childDir, ".maestro", "config.yml")),
    });
  }
  return services.sort((a, b) => a.path.localeCompare(b.path));
}

export function inferEdges(workspaceRoot: string, services: DetectedService[]): DependencyEdge[] {
  const edges: DependencyEdge[] = [];
  const byPath = new Map(services.map((s) => [s.path, s]));
  const names = new Map<string, { path: string; name: string }>();

  for (const service of services) {
    const pkg = readPackageJson(join(workspaceRoot, service.path));
    const name = typeof pkg?.name === "string" ? pkg.name : undefined;
    if (name) names.set(name, { path: service.path, name });
  }

  for (const service of services) {
    const serviceDir = join(workspaceRoot, service.path);
    const pkg = readPackageJson(serviceDir);
    if (!pkg) continue;

    const deps = { ...(pkg.dependencies as Record<string, string> | undefined), ...(pkg.devDependencies as Record<string, string> | undefined) };
    for (const [depName, provider] of names) {
      if (provider.path === service.path) continue;
      if (!(depName in deps)) continue;
      const field = (pkg.dependencies as Record<string, string> | undefined)?.[depName] !== undefined ? "dependencies" : "devDependencies";
      edges.push({
        from: service.path,
        to: provider.path,
        kind: "package",
        reason: `${serviceName(service.path)}/package.json lists "${depName}" as a ${field === "dependencies" ? "dependency" : "devDependency"}`,
      });
    }

    const specFields: ("openapi" | "proto")[] = [];
    if (typeof pkg.openapi === "string") specFields.push("openapi");
    if (typeof pkg.proto === "string") specFields.push("proto");

    for (const specField of specFields) {
      const specPath = pkg[specField] as string;
      const resolved = join(serviceDir, specPath);

      let bestMatch: DetectedService | undefined;
      let bestMatchDirLength = -1;
      for (const other of services) {
        if (other.path === service.path) continue;
        const otherDir = join(workspaceRoot, other.path);
        const rel = relative(otherDir, resolved);
        const contained = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
        if (contained && otherDir.length > bestMatchDirLength) {
          bestMatch = other;
          bestMatchDirLength = otherDir.length;
        }
      }

      if (bestMatch) {
        edges.push({
          from: service.path,
          to: bestMatch.path,
          kind: "openapi",
          reason: `${serviceName(service.path)}/package.json "${specField}" field points at ${specPath}`,
        });
      }
    }
  }

  return edges.filter((e) => byPath.has(e.from) && byPath.has(e.to));
}

function stronglyConnectedComponents(nodes: string[], edges: DependencyEdge[]): string[][] {
  const adjacency = new Map<string, string[]>(nodes.map((n) => [n, []]));
  for (const edge of edges) {
    if (adjacency.has(edge.from) && adjacency.has(edge.to)) adjacency.get(edge.from)!.push(edge.to);
  }

  let nextIndex = 0;
  const indexOf = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  function strongconnect(v: string): void {
    indexOf.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency.get(v) ?? []) {
      if (!indexOf.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indexOf.get(w)!));
      }
    }

    if (lowlink.get(v) === indexOf.get(v)) {
      const component: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      components.push(component);
    }
  }

  for (const v of nodes) {
    if (!indexOf.has(v)) strongconnect(v);
  }
  return components;
}

/** True if `to` is reachable from `from` by following `adjacency`'s "depends on" edges. */
function reachable(adjacency: Map<string, Set<string>>, from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node === to) return true;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const next of adjacency.get(node) ?? []) stack.push(next);
  }
  return false;
}

/** Merges a prior confirmed order with fresh edges via a constrained topological sort, valid
 * by construction: the graph is the fresh edges (restricted to `nodes`) plus chain edges
 * between consecutive services of `priorOrder`, so unchanged services keep their exact prior
 * relative order. A fresh edge that would create a cycle against that chain is dropped and
 * reported in `orderConflicts` instead of silently broken or thrown; the chain always wins.
 * Kahn's algorithm resolves ties among ready nodes with newly added services first
 * (alphabetical), then unchanged services (at most one is ever ready at a time, since the
 * chain fixes their relative order). */
function mergeOrder(
  nodes: string[],
  freshEdges: DependencyEdge[],
  priorOrder: string[],
  added: string[],
): { order: string[]; orderConflicts: OrderConflict[] } {
  const nodeSet = new Set(nodes);
  const adjacency = new Map<string, Set<string>>(nodes.map((n) => [n, new Set<string>()]));

  for (let i = 0; i + 1 < priorOrder.length; i++) {
    adjacency.get(priorOrder[i + 1]!)!.add(priorOrder[i]!);
  }

  const addedSet = new Set(added);
  const freshByPair = new Map<string, DependencyEdge>();
  for (const edge of freshEdges) {
    if (!nodeSet.has(edge.from) || !nodeSet.has(edge.to) || edge.from === edge.to) continue;
    freshByPair.set(`${edge.from}\u0000${edge.to}`, edge);
  }
  // Try edges whose consumer (`from`) is an already-placed/unchanged service first, and edges
  // whose consumer is a newly added service last: on a conflict this prefers keeping a new
  // service before its earliest existing consumer over keeping it after its own provider.
  const sortedFresh = [...freshByPair.values()].sort((a, b) => {
    const rank = (e: DependencyEdge) => (addedSet.has(e.from) ? 1 : 0);
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.from === b.from ? a.to.localeCompare(b.to) : a.from.localeCompare(b.from);
  });

  const orderConflicts: OrderConflict[] = [];
  for (const edge of sortedFresh) {
    const deps = adjacency.get(edge.from)!;
    if (deps.has(edge.to)) continue;
    if (reachable(adjacency, edge.to, edge.from)) {
      orderConflicts.push({
        from: edge.from,
        to: edge.to,
        reason: `kept the confirmed order instead of ${serviceName(edge.from)} depending on ${serviceName(edge.to)} (${edge.reason})`,
      });
      continue;
    }
    deps.add(edge.to);
  }

  const inDegree = new Map(nodes.map((n) => [n, adjacency.get(n)!.size]));
  const dependents = new Map<string, string[]>(nodes.map((n) => [n, []]));
  for (const n of nodes) {
    for (const dep of adjacency.get(n)!) dependents.get(dep)!.push(n);
  }

  const placed = new Set<string>();
  const result: string[] = [];
  for (;;) {
    const ready = nodes.filter((n) => !placed.has(n) && inDegree.get(n) === 0);
    if (ready.length === 0) break;
    ready.sort((a, b) => {
      const rank = (n: string) => (addedSet.has(n) ? 0 : 1);
      const diff = rank(a) - rank(b);
      return diff !== 0 ? diff : a.localeCompare(b);
    });
    const next = ready[0]!;
    placed.add(next);
    result.push(next);
    for (const dependent of dependents.get(next) ?? []) {
      inDegree.set(dependent, inDegree.get(dependent)! - 1);
    }
  }

  return { order: result, orderConflicts };
}

function kahn(nodes: string[], edges: DependencyEdge[]): string[] {
  const nodeSet = new Set(nodes);
  const inDegree = new Map(nodes.map((p) => [p, 0]));
  const dependents = new Map<string, string[]>(nodes.map((p) => [p, []]));

  for (const edge of edges) {
    if (!nodeSet.has(edge.from) || !nodeSet.has(edge.to)) continue;
    inDegree.set(edge.from, (inDegree.get(edge.from) ?? 0) + 1);
    dependents.get(edge.to)!.push(edge.from);
  }

  const placed = new Set<string>();
  const result: string[] = [];

  for (;;) {
    const ready = nodes
      .filter((p) => !placed.has(p) && (inDegree.get(p) ?? 0) === 0)
      .sort((a, b) => a.localeCompare(b));
    if (ready.length === 0) break;
    const next = ready[0]!;
    placed.add(next);
    result.push(next);
    for (const dependent of dependents.get(next) ?? []) {
      inDegree.set(dependent, (inDegree.get(dependent) ?? 0) - 1);
    }
  }

  return result;
}

export function order(services: DetectedService[], edges: DependencyEdge[]): { order: string[]; cycle: string[] } {
  const paths = services.map((s) => s.path);
  const components = stronglyConnectedComponents(paths, edges);

  const cycleNodes = new Set<string>();
  for (const component of components) {
    if (component.length > 1) {
      for (const node of component) cycleNodes.add(node);
    } else {
      const node = component[0]!;
      if (edges.some((e) => e.from === node && e.to === node)) cycleNodes.add(node);
    }
  }

  const cycle = [...cycleNodes].sort((a, b) => a.localeCompare(b));
  const remaining = paths.filter((p) => !cycleNodes.has(p));
  const remainingEdges = edges.filter((e) => !cycleNodes.has(e.from) && !cycleNodes.has(e.to));

  const resolvedOrder = kahn(remaining, remainingEdges);
  return { order: [...resolvedOrder, ...cycle], cycle };
}

type ExistingWorkspaceConfig = {
  services: string[];
  confirmedRecipes: Record<string, StackRecipe>;
  docs_home?: string;
  stack_idle_timeout?: number;
  controller_cap?: number;
};

function readExistingConfig(workspaceRoot: string): ExistingWorkspaceConfig | undefined {
  const path = join(workspaceRoot, ".maestro", "workspace.yml");
  if (!existsSync(path)) return undefined;
  try {
    const parsed = parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object") return undefined;
    const rawServices = (parsed as Record<string, unknown>).services;
    if (!Array.isArray(rawServices)) return undefined;
    const serviceEntries = parseExistingServiceEntries(rawServices);
    if (!serviceEntries) return undefined;
    // A hand-edited workspace.yml could carry a duplicate path; keep only its first occurrence
    // so a duplicate never builds a self-edge in the prior-order chain.
    const seen = new Set<string>();
    const services = serviceEntries.paths.filter((s) => {
      if (seen.has(s)) return false;
      seen.add(s);
      return true;
    });

    const docsHome = (parsed as Record<string, unknown>).docs_home;
    const stackIdleTimeout = (parsed as Record<string, unknown>).stack_idle_timeout;
    const controllerCap = (parsed as Record<string, unknown>).controller_cap;

    return {
      services,
      confirmedRecipes: serviceEntries.confirmedRecipes,
      docs_home: typeof docsHome === "string" ? docsHome : undefined,
      stack_idle_timeout: typeof stackIdleTimeout === "number" ? stackIdleTimeout : undefined,
      controller_cap: typeof controllerCap === "number" ? controllerCap : undefined,
    };
  } catch {
    return undefined;
  }
}

export function detect(workspaceRoot: string): DetectResult {
  workspaceRoot = resolve(workspaceRoot);
  const existing = readExistingConfig(workspaceRoot);
  const services = detectServices(workspaceRoot).map((service) => {
    const proposedRecipe = detectStackRecipe(join(workspaceRoot, service.path));
    const confirmedRecipe = existing?.confirmedRecipes[service.path];
    return {
      ...service,
      ...(proposedRecipe === undefined ? {} : { proposedRecipe }),
      ...(confirmedRecipe === undefined ? {} : { confirmedRecipe }),
    };
  });
  const servicesDir = join(workspaceRoot, "services");
  const detectedPaths = new Set(services.map((s) => s.path));
  const skipped: string[] = [];
  if (existsSync(servicesDir)) {
    for (const child of readdirSync(servicesDir, { withFileTypes: true })) {
      if (!child.isDirectory()) continue;
      const path = `services/${child.name}`;
      if (!detectedPaths.has(path)) skipped.push(path);
    }
  }
  skipped.sort((a, b) => a.localeCompare(b));

  const edges = inferEdges(workspaceRoot, services);
  const { order: proposedOrder, cycle } = order(services, edges);

  let finalOrder = proposedOrder;
  let diff: DetectResult["diff"];
  let orderConflicts: OrderConflict[] = [];

  if (existing) {
    const priorPaths = existing.services;
    const priorSet = new Set(priorPaths);
    const currentSet = new Set(services.map((s) => s.path));

    const added = services.map((s) => s.path).filter((p) => !priorSet.has(p)).sort((a, b) => a.localeCompare(b));
    const removed = priorPaths.filter((p) => !currentSet.has(p)).sort((a, b) => a.localeCompare(b));
    const unchanged = priorPaths.filter((p) => currentSet.has(p)).sort((a, b) => a.localeCompare(b));
    diff = { added, removed, unchanged };

    const cyclePaths = cycle.filter((p) => currentSet.has(p));
    const cycleSet = new Set(cyclePaths);
    const nonCycleNodes = services.map((s) => s.path).filter((p) => !cycleSet.has(p));
    const priorOrder = priorPaths.filter((p) => currentSet.has(p) && !cycleSet.has(p));
    const addedNonCycle = added.filter((p) => !cycleSet.has(p));

    const merged = mergeOrder(nonCycleNodes, edges, priorOrder, addedNonCycle);
    orderConflicts = merged.orderConflicts;
    finalOrder = [...merged.order, ...cyclePaths];
  }

  const existingDocsHome = existing?.docs_home?.replace(/\/+$/, "");
  const docsHome = existingDocsHome
    ? (existingDocsHome.startsWith("/") ? existingDocsHome : join(workspaceRoot, existingDocsHome))
    : join(workspaceRoot, "docs");

  return {
    services,
    skipped,
    edges,
    order: finalOrder,
    cycle,
    docsHome,
    stackIdleTimeout: existing?.stack_idle_timeout,
    controllerCap: existing?.controller_cap ?? 5,
    diff,
    orderConflicts,
  };
}
