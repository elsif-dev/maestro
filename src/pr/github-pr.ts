import { ghApi, ghJson } from "../tracker/gh-api.ts";
import { fromCheckRun, fromStatus, latest, type Check } from "./checks.ts";

const REVIEW_DECISION_QUERY = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ pullRequest(number:$number){ reviewDecision } } }";

export type Pull = {
  number: number;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  mergeSha: string | null;
  head: string;
  branch: string;
  base: string;
  title: string;
  body: string;
};

type GhPull = {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged: boolean;
  merge_commit_sha: string | null;
  head: { sha: string; ref: string };
  base: { ref: string };
  title: string;
  body: string;
};

function toPull(json: GhPull): Pull {
  return {
    number: json.number,
    url: json.html_url,
    state: json.state,
    merged: json.merged,
    mergeSha: json.merge_commit_sha ?? null,
    head: json.head.sha,
    branch: json.head.ref,
    base: json.base.ref,
    title: json.title,
    body: json.body,
  };
}

export function prClient(o: { repo: string; env: Record<string, string>; bin?: string }) {
  const bin = o.bin ?? "gh";
  const [owner, name] = o.repo.split("/");
  const base = `repos/${o.repo}`;

  async function call(args: string[], input?: unknown): Promise<any> {
    return ghJson({ bin, env: o.env }, args, input);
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
    async get(n: number): Promise<Pull> {
      const json = (await call([`${base}/pulls/${n}`])) as GhPull;
      return toPull(json);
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
  };
}
