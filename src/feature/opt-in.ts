import { execFileSync } from 'node:child_process';
import { dirname, relative } from 'node:path';
import { parseCommittedAutoApprove } from '../config/load.ts';
import { projectStoreKey } from '../config/load.ts';
import type { GateEventsReader } from '../store/store.ts';
import { ClassificationError } from './check.ts';
import { earliestReadyCommit, gitHistory, historyCommits, type GitHistory } from './history.ts';

export const OPT_IN_CONFIG_PATH = '.maestro/config.yml';

export type PreOptInEvidenceSource = 'ready_commit' | 'gate_start';

export type PreOptInClassification =
  | { kind: 'pre_opt_in'; readyAt: string; optedInAt: string; source: PreOptInEvidenceSource }
  | { kind: 'normal' };

export type ClassifyPreOptInInput = {
  root: string;
  mainCheckout: string;
  configSource?: string;
  featureKey: string;
  stage: string;
  path: string;
  currentStages: string[];
  roles: string[];
  events: GateEventsReader;
  env: Record<string, string>;
  git?: GitHistory;
};

function toClassificationError(error: unknown): ClassificationError {
  return error instanceof ClassificationError ? error : new ClassificationError(error instanceof Error ? error.message : String(error));
}

/** Earliest committer time of a committed, schema-valid `.maestro/config.yml` listing `stage`. */
function configCheckout(source: string, env: Record<string, string>): string {
  return execFileSync('git', ['-C', dirname(source), 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function earliestCommittedOptIn(input: ClassifyPreOptInInput, stage: string, git: GitHistory): number | null {
  const historyRoot = input.configSource ? configCheckout(input.configSource, input.env) : input.root;
  const path = input.configSource ? relative(historyRoot, input.configSource).replaceAll('\\', '/') : OPT_IN_CONFIG_PATH;
  for (const commit of historyCommits(historyRoot, path, input.env, git)) {
    const stages = parseCommittedAutoApprove(commit.text);
    if (stages.includes(stage as typeof stages[number])) return commit.at;
  }
  return null;
}

function earliestEventAt(events: GateEventsReader, key: string, stage: string, path: string, type: string): number | null {
  const at = events.forGate(key, stage, path).filter((row) => row.type === type).map((row) => row.at);
  return at.length === 0 ? null : Math.min(...at);
}

function classify(input: ClassifyPreOptInInput): PreOptInClassification {
  const { root, featureKey, stage, path, currentStages, roles, events, env } = input;
  const git = input.git ?? gitHistory;
  if (!currentStages.includes(stage)) return { kind: 'normal' };

  const projectKey = projectStoreKey(input.mainCheckout);
  const committedAt = earliestCommittedOptIn(input, stage, git);
  const loadedAt = earliestEventAt(events, projectKey, stage, OPT_IN_CONFIG_PATH, 'opt_in_load');
  const optedInCandidates = [committedAt, loadedAt].filter((value): value is number => value !== null);
  if (optedInCandidates.length === 0) return { kind: 'normal' };
  const optedInAt = Math.min(...optedInCandidates);

  const readyCommitAt = earliestReadyCommit(root, path, env, roles, git);
  const gateStartAt = earliestEventAt(events, featureKey, stage, path, 'gate_start');
  const readyCandidates: Array<{ at: number; source: PreOptInEvidenceSource }> = [];
  if (readyCommitAt !== null) readyCandidates.push({ at: readyCommitAt, source: 'ready_commit' });
  if (gateStartAt !== null) readyCandidates.push({ at: gateStartAt, source: 'gate_start' });
  if (readyCandidates.length === 0) return { kind: 'normal' };
  const earliestReady = readyCandidates.reduce((a, b) => (b.at < a.at ? b : a));

  if (!(earliestReady.at < optedInAt)) return { kind: 'normal' };
  return {
    kind: 'pre_opt_in',
    readyAt: new Date(earliestReady.at).toISOString(),
    optedInAt: new Date(optedInAt).toISOString(),
    source: earliestReady.source,
  };
}

/** Shared classifier for hld/qa-plan/plan: recomputed per call, never persisted. */
export async function classifyPreOptIn(input: ClassifyPreOptInInput): Promise<PreOptInClassification> {
  try {
    return classify(input);
  } catch (error) {
    throw toClassificationError(error);
  }
}
