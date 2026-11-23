import { ghApi, ghJson } from "../tracker/gh-api.ts";
import { fromCheckRun, fromStatus, latest, type Check } from "./checks.ts";

const REVIEW_DECISION_QUERY = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ pullRequest(number:$number){ reviewDecision } } }";
const REVIEW_THREADS_QUERY = "query($owner:String!,$name:String!,$number:Int!,$cursor:String){ repository(owner:$owner,name:$name){ pullRequest(number:$number){ reviewThreads(first:100,after:$cursor){ nodes{ isResolved path comments(first:1){ nodes{ url } } } pageInfo{ hasNextPage endCursor } } } } }";

export type Pull = {
  number: number;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  mergeable: boolean | null;
  mergeableState: string;
  mergeSha: string | null;
  head: string;
  branch: string;
  base: string;
  title: string;
  body: string;
};

export type Budget = { expired(): boolean };
export type PrCursor = { page: number; numbers?: number[]; index?: number; pulls?: Pull[] };

type GhPull = {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  mergeable: boolean | null;
  mergeable_state: string;
  merge_commit_sha: string | null;
  head: { sha: string; ref: string };
  base: { ref: string };
  title: string;
  /** GitHub sends null for a PR with no description. */
  body: string | null;
};

function toPull(json: GhPull): Pull {
  return {
    number: json.number,
    url: json.html_url,
    state: json.state,
    merged: json.merged,
    draft: json.draft,
    mergeable: json.mergeable,
    mergeableState: json.mergeable_state,
    mergeSha: json.merge_commit_sha ?? null,
    head: json.head.sha,
    branch: json.head.ref,
    base: json.base.ref,
    title: json.title,
    body: json.body ?? "",
  };
}

export function prClient(o: { repo: string; env: Record<string, string>; bin?: string }) {
  const bin = o.bin ?? "gh";
  const [owner, name] = o.repo.split("/");
  const base = `repos/${o.repo}`;

  async function call(args: string[], input?: unknown): Promise<any> {
    return ghJson({ bin, env: o.env }, args, input);
  }

  async function get(n: number): Promise<Pull> {
    const json = (await call([`${base}/pulls/${n}`])) as GhPull;
    return toPull(json);
  }

  return {
    async defaultBranch(): Promise<string> {
      const json = await call([base]);
      return json.default_branch;
    },
    async commitSha(ref: string): Promise<string> {
      const json = await call([`${base}/commits/${ref}`]);
      return json.sha;
    },
    async findOpen(branch: string): Promise<Pull | null> {
      const pulls = (await call([`${base}/pulls?head=${owner}:${branch}&state=open`])) as GhPull[];
      return pulls.length ? toPull(pulls[0]!) : null;
    },
    async create(p: { head: string; base: string; title: string; body: string; draft?: boolean }): Promise<Pull> {
      const payload: Record<string, unknown> = { head: p.head, base: p.base, title: p.title, body: p.body };
      if (p.draft !== undefined) payload.draft = p.draft;
      const json = (await call(["--method", "POST", `${base}/pulls`, "--input", "-"], payload)) as GhPull;
      return toPull(json);
    },
    async update(n: number, patch: { title?: string; body?: string }): Promise<Pull> {
      const json = (await call(["--method", "PATCH", `${base}/pulls/${n}`, "--input", "-"], patch)) as GhPull;
      return toPull(json);
    },
    get,
    async listMergedSince(since: string, options: { budget: Budget; cursor?: PrCursor }): Promise<{ done: boolean; next?: PrCursor; pulls: Pull[]; truncated: boolean }> {
      let { page = 1, numbers, index = 0, pulls = [] } = options.cursor ?? {};
      while (page <= 2) {
        if (options.budget.expired()) return { done: false, next: { page, numbers, index, pulls }, pulls, truncated: false };
        if (!numbers) {
          const result = await call(["--method", "GET", "search/issues", "-f", `q=repo:${o.repo} is:pr is:merged merged:>=${since}`, "-F", "per_page=50", "-F", `page=${page}`]) as { items: { number: number }[]; total_count?: number };
          numbers = result.items.slice(0, 50).map(item => item.number);
          if (numbers.length === 0) return { done: true, pulls, truncated: false };
        }
        while (index < numbers.length) {
          if (options.budget.expired()) return { done: false, next: { page, numbers, index, pulls }, pulls, truncated: false };
          pulls.push(await get(numbers[index]!));
          index++;
        }
        if (numbers.length < 50) return { done: true, pulls, truncated: false };
        page++;
        numbers = undefined;
        index = 0;
      }
      return { done: true, pulls, truncated: true };
    },
    async hasComment(ref: string, marker: string): Promise<boolean> {
      const match = /^(?:#)?([1-9]\d*)$/.exec(ref) ?? new RegExp(`^https://github\\.com/${o.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/issues/([1-9]\\d*)$`, "i").exec(ref);
      if (!match) throw new Error(`invalid issue ref: ${ref}`);
      const comments = await call(["--paginate", "--slurp", `${base}/issues/${match[1]}/comments?per_page=100`]) as { body: string }[][];
      return comments.flat().some(comment => comment.body.includes(marker));
    },
    async reviewDecision(n: number): Promise<string | null> {
      const json = await call([
        "graphql",
        "-f",
        `query=${REVIEW_DECISION_QUERY}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${n}`,
      ]);
      return json.data.repository.pullRequest.reviewDecision ?? null;
    },
    async reviewThreads(n: number): Promise<{ resolved: boolean; path: string | null; url: string }[]> {
      const threads: { resolved: boolean; path: string | null; url: string }[] = [];
      let cursor: string | null = null;
      do {
        const args = ["graphql", "-f", `query=${REVIEW_THREADS_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${n}`];
        if (cursor !== null) args.push("-f", `cursor=${cursor}`);
        const json = await call(args);
        const page = json.data.repository.pullRequest.reviewThreads as {
          nodes: { isResolved: boolean; path: string | null; comments: { nodes: { url: string }[] } }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
        threads.push(...page.nodes.map(thread => ({ resolved: thread.isResolved, path: thread.path, url: thread.comments.nodes[0]?.url ?? "" })));
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (cursor !== null);
      return threads;
    },
    async merge(n: number, o: { sha: string; method: "merge" }): Promise<{ sha: string }> {
      const json = await call(["--method", "PUT", `${base}/pulls/${n}/merge`, "--input", "-"], { merge_method: o.method, sha: o.sha });
      return { sha: json.sha };
    },
    async checks(sha: string): Promise<Check[]> {
      const pages = (await call(["--paginate", "--slurp", `${base}/commits/${sha}/check-runs`])) as {
        check_runs: Parameters<typeof fromCheckRun>[0][];
      }[];
      const runs = pages.flatMap((page) => page.check_runs).map(fromCheckRun);
      const status = (await call([`${base}/commits/${sha}/status`])) as {
        statuses: Parameters<typeof fromStatus>[0][];
      };
      const statuses = status.statuses.map(fromStatus);
      return latest([...runs, ...statuses]);
    },
    async jobLog(jobId: number): Promise<string> {
      return ghApi({ bin, env: o.env, maxBuffer: 64 * 1024 * 1024, timeoutMs: 120_000 }, [`${base}/actions/jobs/${jobId}/logs`]);
    },
    async rerunFailed(workflowRun: number): Promise<void> {
      await call(["--method", "POST", `${base}/actions/runs/${workflowRun}/rerun-failed-jobs`]);
    },
    /** Reruns every job in the run. Used after cancelling: rerun-failed-jobs may skip jobs whose conclusion is `cancelled`. */
    async rerunAll(workflowRun: number): Promise<void> {
      await call(["--method", "POST", `${base}/actions/runs/${workflowRun}/rerun`]);
    },
    async cancelRun(workflowRun: number): Promise<void> {
      await call(["--method", "POST", `${base}/actions/runs/${workflowRun}/cancel`]);
    },
    async forceCancelRun(workflowRun: number): Promise<void> {
      await call(["--method", "POST", `${base}/actions/runs/${workflowRun}/force-cancel`]);
    },
    async run(workflowRun: number): Promise<{ status: string; conclusion: string | null }> {
      return await call([`${base}/actions/runs/${workflowRun}`]) as { status: string; conclusion: string | null };
    },
    async ensureLabel(label: string, color: string, description: string): Promise<void> {
      try {
        await call(["--method", "POST", `${base}/labels`, "--input", "-"], { name: label, color, description });
      } catch (error) {
        const e = error as Error & { stdout?: string };
        let alreadyExists = false;
        try { alreadyExists = JSON.parse(e.stdout ?? "{}").errors?.some((item: { code?: string }) => item.code === "already_exists") ?? false; } catch {}
        if (!alreadyExists) throw error;
      }
    },
    async addLabels(n: number, names: string[]): Promise<void> {
      await call(["--method", "POST", `${base}/issues/${n}/labels`, "--input", "-"], { labels: names });
    },
    async removeLabel(n: number, label: string): Promise<void> {
      try {
        await call(["--method", "DELETE", `${base}/issues/${n}/labels/${encodeURIComponent(label)}`]);
      } catch (error) {
        if (!/HTTP 404/.test((error as Error).message)) throw error;
      }
    },
    async labels(n: number): Promise<string[]> {
      const result = await call([`${base}/issues/${n}/labels`]) as { name: string }[];
      return result.map(label => label.name);
    },
    async labelledPrs(): Promise<number[]> {
      const result = await call([
        "--method", "GET", "search/issues",
        "-f", `q=repo:${o.repo} is:pr is:open label:merge-queue`,
        "-F", "per_page=100",
      ]) as { items: { number: number }[] };
      return result.items.map(item => item.number);
    },
  };
}
