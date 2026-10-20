import { execFile } from "node:child_process";
import { classify, GitHubAuthError, isAuthFailure, TIMEOUT_EXIT } from "./github-errors.ts";
import { SEVERITIES, parseSeverity, severityLabel } from "./severity.ts";
import { PRIORITIES, PRIORITY_KINDS, SECURITY_LABEL, parsePriority, priorityLabel } from "./priority.ts";
import { STAGE_LABELS } from "./stages.ts";
import { IN_PROGRESS_LABEL } from "./claim.ts";
import { checkParent, cycleError, findCycle, normalize } from "./links.ts";
import { KINDS, TrackerError, TrackerUnavailable, type IssueTracker, type KindSupport, type TrackerCapability, type Ticket, type TicketDraft, type TicketKind, type TicketPatch, type SearchQuery, type Link, type TicketSummary, type Priority } from "./tracker.ts";

const TIMEOUT_MS = 15_000;
const QUERY = "query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ owner{__typename} issueTypes(first:50){ nodes{ name isEnabled } } } }";

type GhLabel = { name: string; color: string; description: string };
type GhIssueType = { name: string; isEnabled: boolean };
type GhIssue = { id: number; number: number; html_url: string; title: string; body: string | null; state: "open" | "closed"; labels: { name: string }[]; assignees?: { login: string }[]; type: { name: string } | null; pull_request?: unknown };

function parseRef(ref: string, repo: string): number {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = /^(?:#)?([1-9]\d*)$/.exec(ref) ?? new RegExp(`^https://github\\.com/${escaped}/issues/([1-9]\\d*)$`, "i").exec(ref);
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new TrackerError("bad_ref", `invalid issue ref: ${ref}`);
  return Number(match[1]);
}

export function githubTracker(o: { repo: string; env: Record<string, string>; bin?: string; createMissingSeverity?: boolean }): IssueTracker {
  const bin = o.bin ?? "gh";
  const [owner, name] = o.repo.split("/");
  const base = `repos/${o.repo}`;
  const capabilities = new Set<TrackerCapability>(["parent", "blocking"]);
  let cache: KindSupport[] | undefined;
  let knownLabels: GhLabel[] = [];
  let login: Promise<string> | undefined;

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
      if (kind === "unavailable") throw isAuthFailure(exit, e.stderr ?? "") ? new GitHubAuthError(message) : new TrackerUnavailable(message);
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
    knownLabels = labels;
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

  function supportFor(kind: TicketKind, support: KindSupport[]): KindSupport {
    const item = support.find(s => s.kind === kind)!;
    if (item.via === "missing") throw new TrackerError("kind_missing", `no type or label for ${kind}; run maestro issue setup`);
    return item;
  }

  function toTicket(json: GhIssue, support: KindSupport[]): Ticket {
    const labels = json.labels.map(l => l.name);
    const typeKind = KINDS.find(k => k === json.type?.name.toLowerCase());
    const labelKind = support.find(s => s.via === "label" && labels.some(l => l.toLowerCase() === s.name?.toLowerCase()))?.kind;
    const fallbackKind = KINDS.find(k => labels.some(l => l.toLowerCase() === `type:${k}` || l.toLowerCase() === k));
    return { ref: `#${json.number}`, url: json.html_url, title: json.title, body: json.body ?? "", kind: typeKind ?? labelKind ?? fallbackKind ?? null,
      severity: parseSeverity(labels), priority: parsePriority(labels), state: json.state, labels, assignees: (json.assignees ?? []).map(a => a.login) };
  }

  async function rawIssue(number: number): Promise<GhIssue> {
    const json = await call([`${base}/issues/${number}`]) as GhIssue;
    if (json.pull_request) throw new TrackerError("not_found", `issue #${number} not found`);
    return json;
  }

  async function parentOf(child: number): Promise<GhIssue | null> {
    try { return await call([`${base}/issues/${child}/parent`]) as GhIssue; }
    catch (error) { if (error instanceof TrackerError && error.code === "not_found") return null; throw error; }
  }

  async function listAt(number: number, suffix: string): Promise<GhIssue[]> {
    const pages = await call(["--paginate", "--slurp", `${base}/issues/${number}/${suffix}?per_page=100`]) as GhIssue[][];
    return pages.flat();
  }

  async function ends(ref: string, l: Link) {
    const relation = normalize(ref, l);
    const first = parseRef(relation.kind === "parent" ? relation.child : relation.blocked, o.repo);
    const second = parseRef(relation.kind === "parent" ? relation.parent : relation.blocker, o.repo);
    if (first === second) throw new TrackerError("invalid", "an issue cannot be linked to itself");
    const [a, b] = await Promise.all([rawIssue(first), rawIssue(second)]);
    return { relation, first, second, a, b };
  }

  async function link(ref: string, l: Link): Promise<void> {
    const { relation, first, second, a, b } = await ends(ref, l);
    if (relation.kind === "parent") {
      const support = await (cache ?? detectFresh());
      checkParent(toTicket(a, support).kind, toTicket(b, support).kind);
      const current = await parentOf(first);
      if (current?.number === second) return;
      if (current) throw new TrackerError("invalid", `#${first} already has parent #${current.number}; unlink it first`);
      await call(["--method", "POST", `${base}/issues/${second}/sub_issues`, "--input", "-"], { sub_issue_id: a.id });
    } else {
      if ((await listAt(first, "dependencies/blocked_by")).some(i => i.number === second)) return;
      const path = await findCycle(first, second, async n => (await listAt(n, "dependencies/blocked_by")).map(i => i.number));
      if (path) throw cycleError(path);
      await call(["--method", "POST", `${base}/issues/${first}/dependencies/blocked_by`, "--input", "-"], { issue_id: b.id });
    }
  }

  async function unlink(ref: string, l: Link): Promise<void> {
    const { relation, first, second, a, b } = await ends(ref, l);
    if (relation.kind === "parent") {
      if ((await parentOf(first))?.number !== second) throw new TrackerError("not_found", `#${first} is not a child of #${second}`);
      await call(["--method", "DELETE", `${base}/issues/${second}/sub_issue`, "--input", "-"], { sub_issue_id: a.id });
    } else {
      if (!(await listAt(first, "dependencies/blocked_by")).some(i => i.number === second)) throw new TrackerError("not_found", `#${first} is not blocked by #${second}`);
      await call(["--method", "DELETE", `${base}/issues/${first}/dependencies/blocked_by/${b.id}`]);
    }
  }

  async function addLabels(number: number, labels: string[]): Promise<void> {
    if (labels.length) await call(["--method", "POST", `${base}/issues/${number}/labels`, "--input", "-"], { labels });
  }

  async function removeLabels(number: number, labels: string[], current: string[]): Promise<void> {
    for (const label of [...new Set(labels.map(name => current.find(l => l.toLowerCase() === name.toLowerCase())).filter((name): name is string => name !== undefined))]) {
      await call(["--method", "DELETE", `${base}/issues/${number}/labels/${encodeURIComponent(label)}`]);
    }
  }

  async function fallbackLabel(kind: TicketKind): Promise<string | undefined> {
    const find = () => knownLabels.find(l => l.name.toLowerCase() === `type:${kind}`) ?? knownLabels.find(l => l.name.toLowerCase() === kind);
    const cached = find();
    if (cached) return cached.name;
    await detectFresh();
    return find()?.name;
  }

  async function ensureSeverity(level: 0 | 1 | 2 | 3): Promise<string> {
    const name = severityLabel(level);
    const existing = knownLabels.find(l => l.name.toLowerCase() === name);
    if (existing) return existing.name;
    if (o.createMissingSeverity === false) throw new TrackerError("kind_missing", `no label for ${name}`);
    const row = SEVERITIES.find(s => s.level === level)!;
    await createLabel(name, `${row.name}: ${row.definition}`);
    knownLabels.push({ name, color: "ededed", description: "" });
    return name;
  }

  async function ensurePriority(level: Priority): Promise<string> {
    const name = priorityLabel(level);
    const existing = knownLabels.find(l => l.name.toLowerCase() === name);
    if (existing) return existing.name;
    const row = PRIORITIES.find(p => p.level === level)!;
    await createLabel(name, `${row.name}: ${row.definition}`);
    knownLabels.push({ name, color: "ededed", description: "" });
    return name;
  }

  function checkPriority(kind: TicketKind | null, priority: Priority | null, labels: string[]): void {
    if (priority !== null && (kind === null || !PRIORITY_KINDS.includes(kind)))
      throw new TrackerError("priority_kind", "priority is for epics and bugs only");
    if (priority === 0 && (kind !== "bug" || !labels.some(l => l.toLowerCase() === SECURITY_LABEL)))
      throw new TrackerError("p0_not_security", "P0 is reserved for security bugs; label it security");
    if (kind === "bug" && priority !== null && priority !== 0 && labels.some(l => l.toLowerCase() === SECURITY_LABEL))
      throw new TrackerError("security_not_p0", "security bugs are always P0");
  }

  function rejectRawPriorityLabels(labels: string[]): void {
    if (labels.some(l => /^priority:/i.test(l)))
      throw new TrackerError("invalid", "set priority with the priority field, not a priority:* label");
  }

  return {
    name: "github", capabilities,
    detect: async () => cache ?? detectFresh(),
    async setup() {
      const support = await (cache ?? detectFresh());
      for (const item of support) if (item.via === "missing") await createLabel(`type:${item.kind}`, "Maestro issue kind");
      for (const severity of SEVERITIES) await createLabel(severityLabel(severity.level), `${severity.name}: ${severity.definition}`);
      for (const priority of PRIORITIES) if (!knownLabels.some(l => l.name.toLowerCase() === priorityLabel(priority.level)))
        await createLabel(priorityLabel(priority.level), `${priority.name}: ${priority.definition}`);
      if (!knownLabels.some(l => l.name.toLowerCase() === SECURITY_LABEL)) await createLabel(SECURITY_LABEL, "Security bug; always P0");
      for (const stage of STAGE_LABELS) if (!knownLabels.some(l => l.name.toLowerCase() === stage.toLowerCase())) await createLabel(stage, "Maestro feature stage");
      if (!knownLabels.some(l => l.name.toLowerCase() === IN_PROGRESS_LABEL)) await createLabel(IN_PROGRESS_LABEL, "Maestro: work in progress");
      return detectFresh();
    },
    async create(d: TicketDraft) {
      rejectRawPriorityLabels(d.labels ?? []);
      const support = await (cache ?? detectFresh());
      const item = supportFor(d.kind, support);
      if (d.severity !== undefined && d.kind !== "bug") throw new TrackerError("severity_not_bug", "severity requires a bug issue");
      checkPriority(d.kind, d.priority ?? null, d.labels ?? []);
      const parent = d.parent === undefined ? undefined : await rawIssue(parseRef(d.parent, o.repo));
      if (parent) checkParent(d.kind, toTicket(parent, support).kind);
      const blockers = [...new Set((d.blockedBy ?? []).map(ref => parseRef(ref, o.repo)))];
      for (const number of blockers) await rawIssue(number);
      const labels = [...(d.labels ?? [])];
      if (item.via === "label") labels.push(item.name!);
      if (d.severity !== undefined) labels.push(await ensureSeverity(d.severity));
      if (d.priority !== undefined) labels.push(await ensurePriority(d.priority));
      const payload: Record<string, unknown> = { title: d.title, body: d.body, labels };
      if (item.via === "type") payload.type = item.name;
      const created = await call(["--method", "POST", `${base}/issues`, "--input", "-"], payload) as GhIssue;
      if (item.via === "type" && !created.type) {
        const fallback = await fallbackLabel(d.kind);
        if (!fallback) throw new TrackerError("type_dropped", `GitHub dropped the type for #${created.number}`);
        await addLabels(created.number, [fallback]);
      }
      try {
        if (parent) await link(`#${created.number}`, { parent: `#${parent.number}` });
        for (const blocker of blockers) await link(`#${created.number}`, { blockedBy: `#${blocker}` });
      } catch (error) {
        if (error instanceof TrackerError) throw new TrackerError(error.code, `created #${created.number}, but linking failed: ${error.message}; run maestro issue link`);
        throw error;
      }
      return toTicket(await rawIssue(created.number), support);
    },
    async get(ref: string) {
      const number = parseRef(ref, o.repo);
      const support = await (cache ?? detectFresh());
      return toTicket(await rawIssue(number), support);
    },
    async comment(ref: string, body: string) {
      const number = parseRef(ref, o.repo);
      await rawIssue(number);
      await call(["--method", "POST", `${base}/issues/${number}/comments`, "--input", "-"], { body });
    },
    async relations(ref: string) {
      const number = parseRef(ref, o.repo);
      await rawIssue(number);
      const support = await (cache ?? detectFresh());
      const summary = (issue: GhIssue): TicketSummary => {
        const { ref, title, state, kind } = toTicket(issue, support);
        return { ref, title, state, kind };
      };
      const [parent, children, blockedBy, blocking] = await Promise.all([
        parentOf(number), listAt(number, "sub_issues"), listAt(number, "dependencies/blocked_by"), listAt(number, "dependencies/blocking"),
      ]);
      return { parent: parent ? summary(parent) : null, children: children.map(summary), blockedBy: blockedBy.map(summary), blocking: blocking.map(summary) };
    },
    link,
    unlink,
    async search(q: SearchQuery) {
      const support = await (cache ?? detectFresh());
      const text = q.text.replace(/(?:^|\s)(?:repo|org|user):(?:"[^"]*"|\S+)/gi, " ").trim().replace(/\s+/g, " ");
      const parts = [text, `repo:${o.repo}`, "is:issue"];
      if (q.state !== "all") parts.push(`state:${q.state ?? "open"}`);
      if (q.kind) {
        const item = supportFor(q.kind, support);
        parts.push(`${item.via === "type" ? "type" : "label"}:"${item.name}"`);
      }
      const limit = Math.min(50, Math.max(1, q.limit ?? 10));
      const result = await call(["--method", "GET", "search/issues", "-f", `q=${parts.filter(Boolean).join(" ")}`, "-F", `per_page=${limit}`]) as { items: GhIssue[] };
      return result.items.map(item => toTicket(item, support));
    },
    async update(ref: string, p: TicketPatch) {
      rejectRawPriorityLabels(p.addLabels ?? []);
      const number = parseRef(ref, o.repo);
      const support = await (cache ?? detectFresh());
      const current = await rawIssue(number);
      const ticket = toTicket(current, support);
      const effectiveKind = p.kind ?? ticket.kind;
      if (p.severity !== undefined && p.severity !== null && effectiveKind !== "bug") throw new TrackerError("severity_not_bug", "severity requires a bug issue");
      const resultingLabels = ticket.labels.filter(l => !(p.removeLabels ?? []).some(r => r.toLowerCase() === l.toLowerCase()));
      resultingLabels.push(...(p.addLabels ?? []));
      checkPriority(effectiveKind, p.priority === undefined ? parsePriority(resultingLabels) : p.priority, resultingLabels);
      const patch: Record<string, unknown> = {};
      for (const field of ["title", "body", "state"] as const) if (p[field] !== undefined) patch[field] = p[field];
      let resolvedLogin: string | undefined;
      if (p.assignees !== undefined || p.addAssignees !== undefined || p.removeAssignees !== undefined) {
        if (p.assignees?.includes("@me") || p.addAssignees?.includes("@me") || p.removeAssignees?.includes("@me")) {
          login ??= call(["user"]).then((user: { login: string }) => user.login).catch(error => {
            login = undefined;
            throw error;
          });
          resolvedLogin = await login;
        }
        if (p.assignees !== undefined) {
          const seen = new Set<string>();
          patch.assignees = p.assignees.map(name => name === "@me" ? resolvedLogin! : name).filter(name => {
            const key = name.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        }
      }
      let kindLabel: string | undefined;
      if (p.kind) {
        const item = supportFor(p.kind, support);
        if (item.via === "type") patch.type = item.name;
        else { patch.type = null; kindLabel = item.name; }
      }
      const patched = Object.keys(patch).length ? await call(["--method", "PATCH", `${base}/issues/${number}`, "--input", "-"], patch) as GhIssue : current;
      const assignees = (names: string[]) => [...new Map(names.map(name => {
        const resolved = name === "@me" ? resolvedLogin! : name;
        return [resolved.toLowerCase(), resolved] as const;
      })).values()];
      if (p.addAssignees?.length) await call(["--method", "POST", `${base}/issues/${number}/assignees`, "--input", "-"], { assignees: assignees(p.addAssignees) });
      if (p.removeAssignees?.length) await call(["--method", "DELETE", `${base}/issues/${number}/assignees`, "--input", "-"], { assignees: assignees(p.removeAssignees) });
      const remove = [...(p.removeLabels ?? [])];
      const add = [...(p.addLabels ?? [])];
      let addedKindLabel = kindLabel;
      if (p.kind && patch.type && patched.type?.name.toLowerCase() !== String(patch.type).toLowerCase()) {
        const fallback = await fallbackLabel(p.kind);
        if (!fallback) throw new TrackerError("type_dropped", `GitHub dropped the type for #${number}`);
        if (patched.type) await call(["--method", "PATCH", `${base}/issues/${number}`, "--input", "-"], { type: null });
        addedKindLabel = fallback;
      }
      if (p.kind) {
        remove.push(...ticket.labels.filter(l => KINDS.some(k => l.toLowerCase() === k || l.toLowerCase() === `type:${k}`)
          && l.toLowerCase() !== addedKindLabel?.toLowerCase()));
        if (addedKindLabel) add.push(addedKindLabel);
      }
      if (p.severity !== undefined) {
        remove.push(...ticket.labels.filter(l => /^severity:/i.test(l)));
        if (p.severity !== null) add.push(await ensureSeverity(p.severity));
      }
      if (p.priority !== undefined) {
        remove.push(...ticket.labels.filter(l => /^priority:/i.test(l)));
        if (p.priority !== null) add.push(await ensurePriority(p.priority));
      }
      await removeLabels(number, remove, ticket.labels);
      await addLabels(number, [...new Set(add)]);
      return toTicket(await rawIssue(number), support);
    },
  };
}
