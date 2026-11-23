export type ServeHostClock = { now(): number; sleep(ms: number): Promise<void> };

export type ServeHostRegistration = {
  root: string;
  main: string;
  branch: string;
  docsPort: number;
  proxy?: { proxyPort: number; target: string; slug: string };
};

export type ServeHostOptions = {
  stateDir: string;
  port?: number;
  spawn: (entry: string, args: string[]) => Promise<{ pid: number }>;
  kill: (pid: number) => Promise<void>;
  isAlive: (pid: number) => boolean;
  ownsProcess: (pid: number, kind: '_serve-host') => boolean;
  fetchHealth: (port: number, token?: string) => Promise<{ pid: number; build?: string }>;
  clock: ServeHostClock;
  readRegistry?: () => Promise<unknown>;
  openProjectStore?: (main: string) => Promise<unknown>;
  closeProjectStore?: (main: string, store: unknown) => Promise<void>;
};

export type ServeHost = {
  register(registration: ServeHostRegistration): Promise<{ url: string; port: number; pid: number; started: boolean; target?: string }>;
  unregister(root: string): Promise<{ stopped: boolean; proxyStopped: boolean }>;
  registrations(): Promise<ServeHostRegistration[]>;
  control(request: Request): Promise<Response>;
  close(): Promise<void>;
};

/** Optional in-process client for callers and tests using the shared host. */
export type ServeHostClient = Pick<ServeHost, 'register' | 'unregister' | 'registrations'>;
export type ServeHostContext = { serveHost?: ServeHostClient };

export async function createServeHost(_options: ServeHostOptions): Promise<ServeHost> {
  throw new Error('not implemented');
}
