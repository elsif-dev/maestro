export type Cohort = "baseline" | "brokered";
export type CommandSampleKind = "setup" | "prepare" | "test";

export type ThroughputRun = {
  id: string;
  checkout: string;
  cohort: Cohort;
  createdAt: number;
  concludedAt: number | null;
  status: string;
  leaseWaitMs: number;
  leaseWaitStartedAt: number | null;
  prefixIdentities: string | null;
  loadAttributable: boolean | null;
  workerStartedAt: number | null;
};

export type ThroughputSample = {
  checkout: string;
  kind: CommandSampleKind;
  command: string;
  cohort: Cohort;
  runId: string;
  startedAt: number;
  endedAt: number;
  wallMs: number;
};

export type ThroughputWindow = { runs: ThroughputRun[]; samples: ThroughputSample[]; leaseWaitRuns: ThroughputRun[] };
