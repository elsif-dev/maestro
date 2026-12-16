/** Fake for F13/F14's repo-session seam: `RepoSessionRunner`. */
export type RepoSessionResult = { ok: true; summary: string; worktrees: string[] } | { ok: false; error: string };

export type RepoSessionRunner = {
  kickoff(repoPath: string): Promise<RepoSessionResult>;
  wrapup(repoPath: string): Promise<RepoSessionResult>;
};

export type RepoSessionCall = { kind: "kickoff" | "wrapup"; repo: string };

type ScriptEntry = RepoSessionResult | "throw";

export type KickoffWrapupScript = {
  kickoff?: Record<string, ScriptEntry | ScriptEntry[]>;
  wrapup?: Record<string, ScriptEntry | ScriptEntry[]>;
};

export function createFakeKickoffWrapup(script: KickoffWrapupScript = {}): { runner: RepoSessionRunner; calls: RepoSessionCall[] } {
  const calls: RepoSessionCall[] = [];
  const indices = { kickoff: new Map<string, number>(), wrapup: new Map<string, number>() };

  function resolve(kind: "kickoff" | "wrapup", repo: string): RepoSessionResult {
    const table = script[kind] ?? {};
    const entry = table[repo];
    if (entry === undefined) throw new Error(`kickoff-wrapup fake: no scripted ${kind} result for ${repo}`);
    let value: ScriptEntry;
    if (Array.isArray(entry)) {
      const map = indices[kind];
      const i = map.get(repo) ?? 0;
      value = entry[Math.min(i, entry.length - 1)];
      map.set(repo, i + 1);
    } else {
      value = entry;
    }
    if (value === "throw") throw new Error(`kickoff-wrapup fake: simulated crash during ${kind} for ${repo}`);
    return value;
  }

  const runner: RepoSessionRunner = {
    async kickoff(repoPath) {
      calls.push({ kind: "kickoff", repo: repoPath });
      return resolve("kickoff", repoPath);
    },
    async wrapup(repoPath) {
      calls.push({ kind: "wrapup", repo: repoPath });
      return resolve("wrapup", repoPath);
    },
  };

  return { runner, calls };
}
