/** Fake for F9/F10/F12's per-repo merge-queue seam: `RepoMergeQueue`. */
export type EnqueueResult = { state: "queued"; position: number } | { manual: string } | { error: string };
export type WaitResult =
  | { state: "pending" }
  | { state: "merged"; merge_sha: string }
  | { state: "bounced"; reason: string }
  | { state: "failed"; reason: string }
  | { state: "dequeued" };

export type RepoMergeQueue = {
  enqueue(input: { repo: string; pr: number; reportTo: string }): Promise<EnqueueResult>;
  wait(input: { repo: string; pr: number }): Promise<WaitResult>;
  status(repo: string): Promise<Array<{ pr: number; state: string }>>;
  dequeue(input: { repo: string; pr: number }): Promise<void>;
};

export type MergeQueueCall =
  | { method: "enqueue"; args: { repo: string; pr: number; reportTo: string } }
  | { method: "wait"; args: { repo: string; pr: number } }
  | { method: "status"; args: { repo: string } }
  | { method: "dequeue"; args: { repo: string; pr: number } };

export type MergeQueueScript = {
  /** Per repo, overrides the default `{ state: "queued", position }` response. */
  enqueue?: Record<string, EnqueueResult>;
  /** Per repo and pr, the sequence of `wait()` results, e.g. [pending, pending, merged]. */
  wait?: Record<string, Record<number, WaitResult[]>>;
};

type RepoEntry = { waitQueue: WaitResult[]; state: string; position: number; dequeued: boolean };

export function createFakeMergeQueue(script: MergeQueueScript = {}): { queue: RepoMergeQueue; calls: MergeQueueCall[]; settle(repo: string, pr: number, result: WaitResult): void } {
  const calls: MergeQueueCall[] = [];
  const repos = new Map<string, Map<number, RepoEntry>>();

  function repoEntries(repo: string): Map<number, RepoEntry> {
    let entries = repos.get(repo);
    if (!entries) {
      entries = new Map();
      repos.set(repo, entries);
    }
    return entries;
  }

  const queue: RepoMergeQueue = {
    async enqueue(input) {
      calls.push({ method: "enqueue", args: input });
      const entries = repoEntries(input.repo);
      const scripted = script.enqueue?.[input.repo];
      if (scripted && scripted.state !== "queued") return scripted;
      const position = scripted && scripted.state === "queued" ? scripted.position : [...entries.values()].filter((e) => e.state === "queued").length + 1;
      entries.set(input.pr, { waitQueue: [...(script.wait?.[input.repo]?.[input.pr] ?? [])], state: "queued", position, dequeued: false });
      return { state: "queued", position };
    },

    async wait(input) {
      calls.push({ method: "wait", args: input });
      const entries = repoEntries(input.repo);
      const entry = entries.get(input.pr);
      if (!entry) throw new Error(`merge-queue fake: wait() called for ${input.repo}#${input.pr} before enqueue()`);
      if (entry.dequeued) return { state: "dequeued" };
      const next = entry.waitQueue.shift() ?? { state: "pending" as const };
      entry.state = next.state;
      return next;
    },

    async status(repo) {
      calls.push({ method: "status", args: { repo } });
      return [...repoEntries(repo).entries()].map(([pr, entry]) => ({ pr, state: entry.state }));
    },

    async dequeue(input) {
      calls.push({ method: "dequeue", args: input });
      const entry = repoEntries(input.repo).get(input.pr);
      if (entry) {
        entry.state = "dequeued";
        entry.dequeued = true;
        entry.waitQueue = [];
      }
    },
  };

  return {
    queue,
    calls,
    settle(repo, pr, result) {
      const entries = repoEntries(repo);
      const entry = entries.get(pr);
      if (entry) entry.waitQueue = [result];
      else entries.set(pr, { waitQueue: [result], state: "queued", position: 1, dequeued: false });
    },
  };
}
