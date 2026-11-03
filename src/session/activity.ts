import type { Budget, PrCursor, Pull } from "../pr/github-pr.ts";
import type { Ticket } from "../tracker/tracker.ts";
import type { SessionDeps } from "./deps.ts";

export type ActivityCursor = {
  issues?: Ticket[];
  bugs?: Ticket[];
  pulls?: Pull[];
  prCursor?: PrCursor;
  truncated?: { issues?: boolean; bugs?: boolean; pulls?: boolean };
  notes?: string[];
};
export type Activity = ActivityCursor & { done: boolean; next?: ActivityCursor; note?: string; touchedIssues?: string[] };

export async function sessionActivity(deps: SessionDeps, sinceIso: string, o: { budget: Budget; cursor?: ActivityCursor }): Promise<Activity> {
  const state: ActivityCursor = { ...o.cursor, truncated: { ...o.cursor?.truncated }, notes: [...new Set(o.cursor?.notes ?? [])] };
  const notes = state.notes!;
  if (!deps.tracker) {
    if (!notes.includes("tracker not configured")) notes.push("tracker not configured");
  } else {
    for (const section of ["issues", "bugs"] as const) {
      if (state[section]) continue;
      if (o.budget.expired()) return { ...state, done: false, next: state, note: notes.join("; ") };
      try {
        const rows = await deps.tracker.search({ text: section === "issues" ? `closed:>=${sinceIso}` : `created:>=${sinceIso}`, state: section === "issues" ? "closed" : "all", ...(section === "bugs" ? { kind: "bug" } : {}), limit: 50 }) as Ticket[];
        state[section] = rows.slice(0, 50);
        state.truncated![section] = rows.length >= 50;
      } catch (error) { notes.push(`${section} unavailable: ${String(error)}`); }
    }
  }
  if (!deps.prClient) {
    if (!notes.includes("PR client not configured")) notes.push("PR client not configured");
  } else if (!state.pulls || state.prCursor !== undefined) {
    if (o.budget.expired()) return { ...state, done: false, next: state, note: notes.join("; ") };
    try {
      const result = await deps.prClient.listMergedSince(sinceIso, { budget: o.budget, cursor: state.prCursor });
      state.pulls = result.pulls;
      state.truncated!.pulls = result.truncated ?? result.pulls.length >= 100;
      state.prCursor = result.done ? undefined : result.next;
      if (!result.done) return { ...state, done: false, next: state, note: notes.join("; ") };
    } catch (error) { notes.push(`merged PRs unavailable: ${String(error)}`); }
  }
  const touchedIssues = [...new Set([...(state.issues ?? []), ...(state.bugs ?? [])].map(ticket => ticket.ref))];
  return { ...state, done: true, note: notes.join("; "), touchedIssues };
}

export async function hasSessionComment(deps: SessionDeps, ref: string, sessionId: string | number): Promise<boolean> {
  return deps.prClient ? deps.prClient.hasComment(ref, `<!-- maestro-session:${sessionId} -->`) : false;
}
