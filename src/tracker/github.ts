import { execFile } from "node:child_process";
import { classify, TIMEOUT_EXIT } from "./github-errors.ts";
import { SEVERITIES, severityLabel } from "./severity.ts";
import { KINDS, TrackerError, TrackerUnavailable, type IssueTracker, type KindSupport, type TrackerCapability } from "./tracker.ts";

const TIMEOUT_MS = 15_000;
const QUERY = "query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ owner{__typename} issueTypes(first:50){ nodes{ name isEnabled } } } }";

type GhLabel = { name: string; color: string; description: string };
type GhIssueType = { name: string; isEnabled: boolean };

export function githubTracker(o: { repo: string; env: Record<string, string>; bin?: string }): IssueTracker {
  const bin = o.bin ?? "gh";
  const [owner, name] = o.repo.split("/");
  const base = `repos/${o.repo}`;
  const capabilities = new Set<TrackerCapability>();
  let cache: KindSupport[] | undefined;

  async function call(args: string[], input?: unknown): Promise<any> {
    let stdout: string;
    try {
      stdout = await new Promise<string>((resolve, reject) => {
        const child = execFile(bin, ["api", "-H", "Accept: application/vnd.github+json", ...args], { env: o.env, encoding: "utf8", timeout: TIMEOUT_MS, killSignal: "SIGKILL" },
          (error, output, stderr) => {
            if (error) { Object.assign(error, { stdout: output, stderr }); reject(error); }
            else resolve(output);
          });
        child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
      });
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean; signal?: string };
      const exit = e.killed || e.signal || typeof e.code !== "number" ? TIMEOUT_EXIT : e.code;
      const kind = classify(exit, e.stderr ?? "");
      const message = e.killed || e.signal ? `gh api timed out` : e.stderr?.trim() || e.message || "gh api failed";
      if (kind === "unavailable") throw new TrackerUnavailable(message);
      throw Object.assign(new TrackerError(kind === "ok" ? "invalid" : kind, message), { stdout: e.stdout ?? "" });
    }
    return stdout.trim() ? JSON.parse(stdout) : {};
  }

  async function detectFresh(): Promise<KindSupport[]> {
    const graph = await call(["graphql", "-f", `query=${QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`]);
    const issueTypes = graph.data.repository.issueTypes as { nodes: GhIssueType[] } | null;
    if (issueTypes) capabilities.add("types"); else capabilities.delete("types");
    const pages = await call(["--paginate", "--slurp", `${base}/labels?per_page=100`]) as GhLabel[][];
    const labels = pages.flat();
    cache = KINDS.map(kind => {
      const type = issueTypes?.nodes.find(t => t.isEnabled && t.name.toLowerCase() === kind);
      if (type) return { kind, via: "type", name: type.name };
      const preferred = labels.find(l => l.name.toLowerCase() === `type:${kind}`);
      const bare = labels.find(l => l.name.toLowerCase() === kind);
      const label = preferred ?? bare;
      return label ? { kind, via: "label", name: label.name } : { kind, via: "missing" };
    });
    return cache;
  }

  async function createLabel(name: string, description: string): Promise<void> {
    try { await call(["--method", "POST", `${base}/labels`, "--input", "-"], { name, color: "ededed", description: description.slice(0, 100) }); }
    catch (error) {
      if (!(error instanceof TrackerError && error.code === "invalid")) throw error;
      let response: unknown;
      try { response = JSON.parse((error as TrackerError & { stdout?: string }).stdout ?? ""); }
      catch { throw error; }
      if (!response || typeof response !== "object" || !("errors" in response) || !Array.isArray(response.errors) ||
        !response.errors.some(item => item && typeof item === "object" && item.code === "already_exists")) throw error;
    }
  }

  return {
    name: "github", capabilities,
    detect: async () => cache ?? detectFresh(),
    async setup() {
      const support = await (cache ?? detectFresh());
      for (const item of support) if (item.via === "missing") await createLabel(`type:${item.kind}`, "Maestro issue kind");
      for (const severity of SEVERITIES) await createLabel(severityLabel(severity.level), `${severity.name}: ${severity.definition}`);
      return detectFresh();
    },
    async create() { throw new Error("not implemented"); },
    async get() { throw new Error("not implemented"); },
    async search() { throw new Error("not implemented"); },
    async update() { throw new Error("not implemented"); },
  };
}
