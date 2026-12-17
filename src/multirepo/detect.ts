import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { parse } from "yaml";
import { isValidGitMarker } from "./git-marker.ts";
import type { DependencyEdge, DetectedService, DetectResult } from "./types.ts";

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
    const services = (parsed as Record<string, unknown>).services;
    if (!Array.isArray(services) || !services.every((s) => typeof s === "string")) return undefined;

    const docsHome = (parsed as Record<string, unknown>).docs_home;
    const stackIdleTimeout = (parsed as Record<string, unknown>).stack_idle_timeout;
    const controllerCap = (parsed as Record<string, unknown>).controller_cap;

    return {
      services,
      docs_home: typeof docsHome === "string" ? docsHome : undefined,
      stack_idle_timeout: typeof stackIdleTimeout === "number" ? stackIdleTimeout : undefined,
      controller_cap: typeof controllerCap === "number" ? controllerCap : undefined,
    };
  } catch {
    return undefined;
  }
}

export function detect(workspaceRoot: string): DetectResult {
  const services = detectServices(workspaceRoot);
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

  const existing = readExistingConfig(workspaceRoot);
  let finalOrder = proposedOrder;
  let diff: DetectResult["diff"];

  if (existing) {
    const priorPaths = existing.services;
    const priorSet = new Set(priorPaths);
    const currentSet = new Set(services.map((s) => s.path));

    const added = services.map((s) => s.path).filter((p) => !priorSet.has(p)).sort((a, b) => a.localeCompare(b));
    const removed = priorPaths.filter((p) => !currentSet.has(p)).sort((a, b) => a.localeCompare(b));
    const unchanged = priorPaths.filter((p) => currentSet.has(p)).sort((a, b) => a.localeCompare(b));
    diff = { added, removed, unchanged };

    const priorOrder = priorPaths.filter((p) => currentSet.has(p));
    const positionInFresh = new Map(proposedOrder.map((p, i) => [p, i]));
    const addedSorted = [...added].sort((a, b) => (positionInFresh.get(a) ?? 0) - (positionInFresh.get(b) ?? 0));

    const merged: string[] = [...priorOrder];
    // Indices, within `merged`, of new services already inserted this loop — kept in step
    // with `merged` itself (bumped whenever a later splice lands at or before one) so a new
    // service with no edge at all to its new siblings still lands after whichever of them
    // addedSorted (the fresh Kahn order) already placed, instead of only being bounded by
    // edges to the unchanged services.
    const insertedNewIndices: number[] = [];
    for (const path of addedSorted) {
      if (cycle.includes(path)) continue;

      // Lower bound: one position past the last already-placed provider of `path`.
      let lastProviderIndex = -1;
      for (let i = 0; i < merged.length; i++) {
        if (edges.some((e) => e.from === path && e.to === merged[i])) lastProviderIndex = i;
      }
      const lastNewIndex = insertedNewIndices.length > 0 ? Math.max(...insertedNewIndices) : -1;

      // Upper bound: the first already-placed consumer of `path`, if any (otherwise the
      // tail of `merged`) — the last position `path` could occupy without landing after
      // a node that depends on it.
      let upperBound = merged.length;
      for (let i = 0; i < merged.length; i++) {
        if (edges.some((e) => e.from === merged[i] && e.to === path)) {
          upperBound = i;
          break;
        }
      }

      // Prefer keeping `path` after every new service addedSorted already placed before it
      // (process order), but only when that still fits under the upper bound; otherwise fall
      // back to the edge-only lower bound so a genuine conflict is still resolved as above.
      const providerLowerBound = lastProviderIndex + 1;
      const processLowerBound = Math.max(providerLowerBound, lastNewIndex + 1);
      const lowerBound = processLowerBound <= upperBound ? processLowerBound : providerLowerBound;

      // Insert at the lower bound when it's consistent with the upper bound (the normal
      // case): that satisfies every edge `path` has to an already-placed service. On a
      // conflict (lowerBound > upperBound: an already-placed consumer of `path` sits
      // before an already-placed provider of `path`, which only the prior order's fixed
      // positions make unsatisfiable), prefer the upper bound instead — `path` lands
      // before its earliest consumer, since a consumer missing its dependency is the
      // more visible break than `path` landing ahead of one of its own providers.
      const insertAt = lowerBound <= upperBound ? lowerBound : upperBound;
      merged.splice(insertAt, 0, path);
      for (let i = 0; i < insertedNewIndices.length; i++) {
        if (insertedNewIndices[i]! >= insertAt) insertedNewIndices[i]!++;
      }
      insertedNewIndices.push(insertAt);
    }
    const cyclePaths = cycle.filter((p) => currentSet.has(p));
    finalOrder = [...merged, ...cyclePaths.filter((p) => !merged.includes(p))];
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
  };
}
