import { posix } from 'node:path';
import { diffRenderables, type RenderableFile } from '../ux/renderables.ts';

export type GateEvent = {
  key: string;
  stage: string;
  path: string;
  version: 1;
  type: string;
  unique_key: string;
  at: number;
  data: unknown;
  revision_hash?: string | null;
};

export type UxGateEvents = {
  forGate(featureKey: string, stage: string, docPath: string): GateEvent[];
  appendOnce(event: GateEvent): GateEvent;
};

function gateEventsCapability(store: unknown): UxGateEvents | undefined {
  if (!store || typeof store !== 'object' || !('gateEvents' in store)) return undefined;
  const events = (store as { gateEvents?: UxGateEvents }).gateEvents;
  if (events === undefined || events === null) return undefined;
  if (typeof events !== 'object' || typeof events.forGate !== 'function' || typeof events.appendOnce !== 'function') {
    throw new Error('UX gate event store capability is invalid');
  }
  return events;
}

export function gateReaderFromStore(store: unknown): Pick<UxGateEvents, 'forGate'> | undefined {
  const events = gateEventsCapability(store);
  return events ? { forGate: (featureKey, stage, docPath) => events.forGate(featureKey, stage, docPath) } : undefined;
}

export function gateEventsFromStore(store: unknown): UxGateEvents | undefined {
  return gateEventsCapability(store);
}

function gatePath(path: string): string {
  if (path.includes('\\') || posix.isAbsolute(path)) throw new Error(`invalid UX gate path: ${path}`);
  const normalized = posix.normalize(path);
  if (normalized === '..' || normalized.startsWith('../') || normalized === '.') throw new Error(`invalid UX gate path: ${path}`);
  return normalized;
}

function read(events: UxGateEvents, featureKey: string, docPath: string): GateEvent[] {
  return events.forGate(featureKey, 'ux', gatePath(docPath));
}

export function startUx(input: {
  events: UxGateEvents;
  featureKey: string;
  docPath: string;
  now: () => number;
}): { created: boolean; startedAt: number } | { result: { error: 'store_unavailable'; stage: 'ux'; started: false }; stderr: string } {
  const path = gatePath(input.docPath);
  try {
    const rows = read(input.events, input.featureKey, path);
    const existing = rows.find((event) => event.type === 'gate_start');
    if (existing) return { created: false, startedAt: existing.at };
    const event: GateEvent = {
      key: input.featureKey, stage: 'ux', path, version: 1, type: 'gate_start',
      unique_key: 'gate_start', at: input.now(), revision_hash: null, data: {},
    };
    const stored = input.events.appendOnce(event);
    return { created: stored === event, startedAt: stored.at };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { result: { error: 'store_unavailable', stage: 'ux', started: false }, stderr: `maestro: feature UX start unavailable: ${message}` };
  }
}

export function recordUxApproval(input: {
  events: UxGateEvents;
  featureKey: string;
  docPath: string;
  commit: string;
  digest: string;
  files: RenderableFile[];
  at: number;
  currentDigest?: string;
}): GateEvent {
  const path = gatePath(input.docPath);
  read(input.events, input.featureKey, path);
  if (input.currentDigest !== undefined && input.currentDigest !== input.digest) {
    throw new Error('renderable digest changed during UX approval');
  }
  const event: GateEvent = {
    key: input.featureKey, stage: 'ux', path, version: 1, type: 'ux_approval',
    unique_key: `ux_approval:${input.commit}`, at: input.at,
    revision_hash: input.commit, data: { digest: input.digest, files: input.files },
  };
  return input.events.appendOnce(event);
}

export type UxReadiness = {
  ready: boolean;
  reason?: string;
  mockupDrift?: { added: string[]; changed: string[]; removed: string[] };
};

export function uxReadiness(input: {
  events: UxGateEvents;
  featureKey: string;
  docPath: string;
  currentDigest: string;
  files: RenderableFile[];
  legacyApproved?: boolean;
  documentChanged?: boolean;
}): UxReadiness {
  if (input.documentChanged) return { ready: false, reason: 'ux.md changed since approval' };
  let rows: GateEvent[];
  try { rows = read(input.events, input.featureKey, input.docPath); }
  catch { return { ready: false, reason: 'UX gate store unavailable' }; }
  const approvals = rows.filter((event) => event.type === 'ux_approval');
  const starts = rows.filter((event) => event.type === 'gate_start');
  if (approvals.length === 0) {
    if (starts.length > 0) return { ready: false, reason: 'UX gate started but approval is incomplete' };
    return { ready: input.legacyApproved === true };
  }
  const latest = approvals.at(-1)!;
  if (latest.version !== 1 || !latest.data || typeof latest.data !== 'object') return { ready: false, reason: 'UX approval evidence is invalid' };
  const data = latest.data as { digest?: unknown; files?: unknown };
  if (typeof data.digest !== 'string' || !Array.isArray(data.files) || !data.files.every((file) =>
    !!file && typeof file === 'object' && typeof (file as RenderableFile).path === 'string' && typeof (file as RenderableFile).sha256 === 'string')) {
    return { ready: false, reason: 'UX approval evidence is invalid' };
  }
  if (data.digest === input.currentDigest) return { ready: true };
  const mockupDrift = diffRenderables(data.files as RenderableFile[], input.files);
  return { ready: false, reason: 'mockup drift: rendered files changed since approval', mockupDrift };
}
