import type { EnsureMcpDaemonOptions } from "./daemon-lifecycle.ts";

export type EnsureResult = { url: string; port: number; pid: number; started: boolean };
export type McpHeadersOptions = {
  env: Record<string, string | undefined>;
  cwd: string;
  configDir: string;
  parentPid: number;
  clock: { now(): number; sleep(ms: number): Promise<void> };
  stateDir: string;
  port: number;
  build: string;
  ensure?: (options: EnsureMcpDaemonOptions) => Promise<EnsureResult>;
  healthy?: (url: string) => Promise<boolean>;
  kill?: () => void;
};

export async function runMcpHeaders(_options: McpHeadersOptions): Promise<{ headers: Record<string, string> }> {
  throw new Error("not implemented");
}
