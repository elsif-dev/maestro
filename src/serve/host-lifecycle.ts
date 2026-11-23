import type { ServeHostClient, ServeHostClock, ServeHostRegistration } from './host.ts';

export type ServeHostLifecycleOptions = {
  stateDir: string;
  entry: string;
  build?: string;
  port?: number;
  spawn: (entry: string, args: string[]) => Promise<{ pid: number }>;
  kill: (pid: number) => Promise<void>;
  isAlive: (pid: number) => boolean;
  ownsProcess: (pid: number, kind: '_serve-host') => boolean;
  fetchHealth: (port: number) => Promise<{ pid: number; build?: string }>;
  clock: ServeHostClock;
  restart?: boolean;
  client?: ServeHostClient;
};

export async function ensureServeHost(_options: ServeHostLifecycleOptions): Promise<{ pid: number; port: number; build?: string }> {
  throw new Error('not implemented');
}

export async function registerServeHost(_options: ServeHostLifecycleOptions & { registration: ServeHostRegistration }): Promise<{ url: string; port: number; pid: number; started: boolean; target?: string }> {
  throw new Error('not implemented');
}

export async function unregisterServeHost(_options: ServeHostLifecycleOptions & { root: string }): Promise<{ stopped: boolean; proxyStopped: boolean }> {
  throw new Error('not implemented');
}

export async function listServeHostRegistrations(_options: ServeHostLifecycleOptions): Promise<ServeHostRegistration[]> {
  throw new Error('not implemented');
}

export async function retireLegacyServeState(_options: ServeHostLifecycleOptions & {
  processes: Array<{ pid: number; kind: '_serve' | '_proxy' | 'foreground' }>;
  closeServeTab?: (root: string) => Promise<void>;
  root: string;
}): Promise<{ retired: number; tabClosed: boolean }> {
  throw new Error('not implemented');
}
