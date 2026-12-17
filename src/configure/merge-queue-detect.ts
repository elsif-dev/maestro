import { execFileSync } from "node:child_process";

type GhCall = { ok: true; json: any } | { ok: false };

function callGh(bin: string, args: string[], env: Record<string, string | undefined>): GhCall {
  let out: string;
  try {
    out = execFileSync(bin, args, { env, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return { ok: false };
  }
  if (!out.trim()) return { ok: false };
  try {
    return { ok: true, json: JSON.parse(out) };
  } catch {
    return { ok: false };
  }
}

export type MergeQueueDetection =
  | { result: "detected"; note: string }
  | { result: "absent" }
  | { result: "error"; note: string };

const MERGE_QUEUE_QUERY = "query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){mergeQueue(branch:$branch){id}}}";

/**
 * Advisory GitHub merge-queue probe, never throwing: classic branch protection exposes no
 * merge-queue field over REST, so detection needs two separate calls — the branch-rules
 * `GET repos/{repo}/rules/branches/{branch}` is GitHub's get-rules-for-a-branch endpoint;
 * it returns active repository and organization rulesets, including `type: "merge_queue"`.
 * A rules hit skips the GraphQL `mergeQueue` lookup (covers classic protection). When rules
 * cannot be checked, GraphQL still gets a chance to detect a queue; without a hit the result
 * remains `"error"`. `"absent"` requires both calls to succeed and find no queue.
 */
export function detectMergeQueue(o: { repo: string; env: Record<string, string | undefined>; bin?: string }): MergeQueueDetection {
  const bin = o.bin ?? "gh";
  const api = (args: string[]) => callGh(bin, ["api", "-H", "Accept: application/vnd.github+json", ...args], o.env);

  const repoInfo = api([`repos/${o.repo}`]);
  const defaultBranch = repoInfo.ok && typeof repoInfo.json?.default_branch === "string" ? repoInfo.json.default_branch : undefined;
  if (!defaultBranch) return { result: "error", note: "could not resolve the repository's default branch" };

  // This endpoint includes applicable organization rulesets; no separate rulesets lookup is needed.
  const rules = api([`repos/${o.repo}/rules/branches/${encodeURIComponent(defaultBranch)}`]);
  const rulesFailed = !rules.ok || !Array.isArray(rules.json);
  if (!rulesFailed && rules.json.some((r: any) => r && typeof r === "object" && r.type === "merge_queue")) {
    return { result: "detected", note: `GitHub merge queue detected on ${defaultBranch}` };
  }

  const [owner, name] = o.repo.split("/");
  const gql = callGh(bin, [
    "api", "graphql",
    "-f", `query=${MERGE_QUEUE_QUERY}`,
    "-f", `owner=${owner}`,
    "-f", `name=${name}`,
    "-f", `branch=${defaultBranch}`,
  ], o.env);
  if (!gql.ok) return { result: "error", note: rulesFailed ? "branch-rules lookup failed" : "graphql mergeQueue lookup failed" };
  const repository = gql.json?.data?.repository;
  if (repository === null || repository === undefined || typeof repository !== "object" || !Object.hasOwn(repository, "mergeQueue")) {
    return { result: "error", note: rulesFailed ? "branch-rules lookup failed" : "graphql mergeQueue lookup failed" };
  }
  if (repository.mergeQueue != null) return { result: "detected", note: `GitHub merge queue detected on ${defaultBranch}` };
  if (rulesFailed) return { result: "error", note: "branch-rules lookup failed" };
  return { result: "absent" };
}
