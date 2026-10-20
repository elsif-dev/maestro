import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireDraftSupport, requireMethod } from "../tracker/links.ts";
import { PRIORITIES } from "../tracker/priority.ts";
import { SEVERITIES } from "../tracker/severity.ts";
import { KINDS, type IssueTracker, type Link, type Priority, type Severity, type TicketDraft } from "../tracker/tracker.ts";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** Register the issue tools shared by the controller and scoped worker servers. */
export function registerIssueTools(
  server: McpServer,
  issue: () => IssueTracker,
  guarded: (fn: () => unknown | Promise<unknown>) => Promise<ToolResult>,
  o: { admin: boolean },
): void {
  const kind = z.enum(KINDS);
  const severity = z.number().int().min(0).max(3);
  const priority = z.number().int().min(0).max(3);
  const priorityHelp = ` Priority is for epics and bugs only. Bug rules: security → P0 (and label \`security\`); flaky test or blocks development → P1; else severity × reach. Scale: ${PRIORITIES.map((p) => `${p.level} ${p.name}: ${p.definition}`).join(" ")}`;
  if (o.admin) server.registerTool("issue_detect", {
    description: "Report for each issue kind (epic, feature, task, bug) whether it uses a native issue type, a label, or is missing.", inputSchema: z.object({}),
  }, () => guarded(() => issue().detect()));
  if (o.admin) server.registerTool("issue_setup", {
    description: "Create only missing type:<kind>, severity:0..3, priority:0..3, security, stage:* and status:in-progress labels.", inputSchema: z.object({}),
  }, () => guarded(() => issue().setup()));
  server.registerTool("issue_create", {
    description: `Create an issue. Run issue_search first to avoid duplicates. Severity is for bugs only. Parent hierarchy: epic > feature > task; bugs can sit under any of those, and nothing can sit under a bug. A blocks B is stored on B. Scale: ${SEVERITIES.map((s) => `${s.level} ${s.name}: ${s.definition}`).join(" ")}${priorityHelp}`,
    inputSchema: z.object({ kind, title: z.string(), body: z.string(), labels: z.array(z.string()).optional(), severity: severity.optional(), priority: priority.optional(), parent: z.string().optional(), blocked_by: z.array(z.string()).optional() }),
  }, (a) => guarded(() => {
    const tracker = issue();
    const draft: TicketDraft = { kind: a.kind, title: a.title, body: a.body, labels: a.labels, severity: a.severity as Severity | undefined, priority: a.priority as Priority | undefined, parent: a.parent, blockedBy: a.blocked_by };
    requireDraftSupport(tracker, draft);
    return tracker.create(draft);
  }));
  server.registerTool("issue_get", {
    description: "Get an issue by number or URL.", inputSchema: z.object({ ref: z.string() }),
  }, (a) => guarded(() => issue().get(a.ref)));
  server.registerTool("issue_comment", {
    description: "Post a comment to an issue.", inputSchema: z.object({ ref: z.string(), body: z.string() }),
  }, (a) => guarded(async () => { await issue().comment(a.ref, a.body); return { ok: true }; }));
  server.registerTool("issue_relations", {
    description: "Get an issue's parent, children, blockers, and issues it blocks. A blocks B is stored on B.", inputSchema: z.object({ ref: z.string() }),
  }, (a) => guarded(() => requireMethod(issue(), "relations")(a.ref)));
  const linkSchema = z.object({ ref: z.string(), parent: z.string().optional(), blocked_by: z.string().optional(), blocks: z.string().optional() });
  const linkOf = (a: z.infer<typeof linkSchema>): Link => ({
    ...(a.parent !== undefined ? { parent: a.parent } : {}),
    ...(a.blocked_by !== undefined ? { blockedBy: a.blocked_by } : {}),
    ...(a.blocks !== undefined ? { blocks: a.blocks } : {}),
  }) as Link;
  server.registerTool("issue_link", {
    description: "Link one relationship. Parent hierarchy: epic > feature > task; bugs can sit under any of those, and nothing can sit under a bug. A blocks B is stored on B.", inputSchema: linkSchema,
  }, (a) => guarded(async () => { await requireMethod(issue(), "link")(a.ref, linkOf(a)); return { ok: true }; }));
  server.registerTool("issue_unlink", {
    description: "Remove one parent or blocking relationship. A blocks B is stored on B.", inputSchema: linkSchema,
  }, (a) => guarded(async () => { await requireMethod(issue(), "unlink")(a.ref, linkOf(a)); return { ok: true }; }));
  server.registerTool("issue_search", {
    description: "Lexical search scoped to the configured repository. Defaults to open issues; limit defaults to 10 and has a maximum of 50.",
    inputSchema: z.object({ text: z.string(), kind: kind.optional(), state: z.enum(["open", "closed", "all"]).optional(), limit: z.number().int().positive().optional() }),
  }, (a) => guarded(() => issue().search(a)));
  server.registerTool("issue_update", {
    description: `Update an issue. Set severity or priority to null to remove it.${priorityHelp}`,
    inputSchema: z.object({ ref: z.string(), title: z.string().optional(), body: z.string().optional(), state: z.enum(["open", "closed"]).optional(), kind: kind.optional(), severity: severity.nullable().optional(), priority: priority.nullable().optional(), add_labels: z.array(z.string()).optional(), remove_labels: z.array(z.string()).optional(), assignees: z.array(z.string()).optional() }),
  }, (a) => guarded(() => issue().update(a.ref, { title: a.title, body: a.body, state: a.state, kind: a.kind, severity: a.severity as Severity | null | undefined, priority: a.priority as Priority | null | undefined, addLabels: a.add_labels, removeLabels: a.remove_labels, assignees: a.assignees })));
}
