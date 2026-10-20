import type { IssueTracker, Ticket } from "./tracker.ts";

export const IN_PROGRESS_LABEL = "status:in-progress";

const errorLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!;

export async function claimIssue(tracker: IssueTracker, ticketOrRef: Ticket | string, o: { branch: string; labels?: string[] }): Promise<{ ref: string; url?: string; claimed: boolean; error?: string }> {
  const ref = typeof ticketOrRef === "string" ? ticketOrRef : ticketOrRef.ref;
  let url = typeof ticketOrRef === "string" ? undefined : ticketOrRef.url;
  try {
    const ticket = typeof ticketOrRef === "string" ? await tracker.get(ref) : ticketOrRef;
    url = ticket.url;
    const seen = new Set<string>();
    const labels = [IN_PROGRESS_LABEL, ...(o.labels ?? [])].filter(label => {
      const key = label.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    await tracker.update(ticket.ref, { addAssignees: ["@me"], addLabels: labels });
    await tracker.comment(ticket.ref, `Started on branch \`${o.branch}\`.`);
    return { ref: ticket.ref, url, claimed: true };
  } catch (error) {
    return { ref, ...(url === undefined ? {} : { url }), claimed: false, error: errorLine(error) };
  }
}

export async function releaseIssue(tracker: IssueTracker, ref: string, o: { merged: boolean }): Promise<{ released: boolean; error?: string }> {
  let firstError: unknown;
  let failed = false;
  try {
    await tracker.update(ref, { removeLabels: [IN_PROGRESS_LABEL] });
  } catch (error) {
    firstError = error;
    failed = true;
  }
  if (!o.merged) {
    try {
      await tracker.update(ref, { removeAssignees: ["@me"] });
    } catch (error) {
      if (!failed) firstError = error;
      failed = true;
    }
  }
  return failed ? { released: false, error: errorLine(firstError) } : { released: true };
}

export function issueBranch(ticket: Ticket): string {
  const prefix = ticket.kind === "bug" ? "fix" : ticket.kind === "feature" || ticket.kind === "epic" ? "feat" : "task";
  const number = /^#?([1-9]\d*)$/.exec(ticket.ref)?.[1] ?? ticket.ref.split("/").at(-1);
  const slug = ticket.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/g, "") || "issue";
  return `${prefix}/${number}-${slug}`;
}

export function issuePrompt(ticket: Ticket): string {
  return `Work on ${ticket.url}: ${ticket.title}${ticket.body ? `\n\n${ticket.body}` : ""}`;
}
