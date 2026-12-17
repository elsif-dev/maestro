import { parseArgs } from "node:util";
import { UsageError } from "../dispatch/launch.ts";
import type { MuxName } from "../mux/mux.ts";

export const USAGE = `usage: maestro <command> [options]
  start [<branch>] [--issue REF] [--prompt TEXT | --prompt-file F | --prompt -] [--base REF] [--mux none|cmux|herdr] [--service NAME]... [--report-to NAME] [--reopen]
  ports [<service>...] [--branch B] [--env]
  serve [--stop | --restart-host] [--json] | [--proxy [<service|url>] --slug <slug> [--json]] | --foreground [<root>] (deprecated: register and exit)
  open <path|url> | --kind KIND [--ref REF] [--file F] [--version V] | --app-service NAME|--app-port N [--app-path P] [--app-slug S]
  feature start REF [--report-to NAME] | ux-start [REF] | resolve REF | stage [REF] | check DOC|REF | new TYPE [REF] | gate DOC [--author-run RUN_ID] [--json] | gate-ask DOC [--json] | gate-verdict DOC --verdict approve|changes-requested --reason TEXT [--json] | approve DOC | signoff [REF] [--set S<n>=<verdict>]... [--by qa|user] [--note T] | signoff-sheet [REF] | signoff-open [REF] | finish [REF]

  dispatch <role> [--tier T] (--brief FILE | --brief-text TEXT | --brief -) [--label L] [--tag k=v]...
           [--timeout MIN] [--cwd DIR] [--mux none|cmux|herdr] [--worktree|--no-worktree] [--setup] [--test] [--task T] [--detach]
  wait <run>... [--for SEC]
  resume <run> (--brief FILE | --brief-text TEXT | --brief -) [--timeout MIN] [--mux none|cmux|herdr] [--detach]
  stop <run>... [--reason R]
  status [<run>...] [--active] (unfiltered: {runs, machine, throughput}; filtered: run array)
  costs [--since DATE] [--tag k=v]... [--by tier|model|tag:K] [--json]
  tune [--dry-run] [--json] [--set runtime=weight]... [--clear runtime]...
  balance-agents [--dry-run] [--json] [--set runtime=weight]... [--clear runtime]... (deprecated alias)
  inbox [--run R] [--all]
  answer <id> (--text T | --file F)
  send <run> --kind note|fix-request|stop (--text T | --file F)
  workspace detect [--json]
  workspace clone <url> [--name NAME]
  workspace validate-docs-home <path> [--json]
  workspace commit --plan FILE [--json]
  issue detect|setup
  issue create --kind K --title T (--body FILE|- | --body-text T) [--severity N] [--priority N] [--label L]... [--parent R] [--blocked-by R]...
  issue get REF
  issue relations REF
  issue link REF (--parent R | --blocked-by R | --blocks R)
  issue unlink REF (--parent R | --blocked-by R | --blocks R)
  issue relink [--worktree PATH] REF
  issue comment REF (--body FILE|- | --body-text T)
  issue search TEXT [--kind K] [--state open|closed|all] [--limit N]
  issue update REF [--title T] [--body FILE|- | --body-text T] [--state S] [--kind K]
               [--severity N|none] [--priority N|none] [--add-label L]... [--remove-label L]... [--assignee L]... [--no-assignees]
  pr create --title T (--body B | --body-file F) [--base B] [--draft] [--replace] [--no-closes]
  pr watch [--interval S] [--appear S] [--timeout MIN]
  pr rerun <check>
  pr merge [--dry-run] [--user-requested] [--json]
  queue enqueue --report-to S | status [--json] | dequeue [--pr N]
  queue resume [--foreground] [--json]
  queue wait --pr N [--for S] [--json]
  features [--json]
  session kickoff [--cursor C] [--json]
  lease exec [--kind suite|file|compile|install] [--attach ID] [--tool-use-id ID] -- <command...>
  session restart [--branch BRANCH]... [--cursor C] [--json]
  session wrapup --phase prepare [--json] | --phase finalize --session ID --prepare SEQ [--outcome W=safe|idle|timeout|unreachable[:status]]... [--outcomes-file F] [--cursor C] [--json] | --phase summary --session ID [--cursor C] [--json]
  merge_queue_wait {pr} is the owner tool for durable outcomes.
  bug-report context [--run ID]...
  bug-report search TEXT
  bug-report file (--input FILE|- | --title T --summary S --happened H --repro R --expected E --actual A --severity N --severity-reason X)
                  [--run ID]... [--comment-on REF] [--dry-run | --confirm-digest D]
  task tree new <title> [--issue R] [--file plan.json] [--json]
  task tree list [--all] [--json]
  task tree show|close <tree> [--json]
  task add <tree> <title> [--parent T] [--body B] [--dep T]... [--json]
  task update <task> [--state S] [--assignee R|--unassign] [--parent T|--top]
              [--dep T]... [--note N] [--title T] [--body B] [--json]
  ux init|versions|check|settle <slug> [--json]
  ux snapshot <slug> --summary T [--json]
  ux revert <slug> <n> [--json]
  ux annotations [<slug>] [--json]
  ux address <id> --reply T [--json]
  ux follow <slug>
  config check
  configure check [--json] [--hook]
  mcp [--worker] [--restart]`;

type Spec = Record<string, { type: "string" | "boolean"; multiple?: boolean }>;

const SPECS: Record<string, Spec> = {
  start: { prompt: { type: "string" }, "prompt-file": { type: "string" }, issue: { type: "string" }, base: { type: "string" }, mux: { type: "string" }, service: { type: "string", multiple: true }, "report-to": { type: "string" }, reopen: { type: "boolean" } },
  ports: { branch: { type: "string" }, env: { type: "boolean" } },
  serve: { stop: { type: "boolean" }, "restart-host": { type: "boolean" }, proxy: { type: "boolean" }, slug: { type: "string" }, json: { type: "boolean" }, foreground: { type: "boolean" } },
  open: { ref: { type: "string" }, kind: { type: "string" }, file: { type: "string" }, version: { type: "string" }, "app-service": { type: "string" }, "app-port": { type: "string" }, "app-path": { type: "string" }, "app-slug": { type: "string" } },
  feature: { set: { type: "string", multiple: true }, by: { type: "string" }, note: { type: "string" }, readiness: { type: "string" }, "report-to": { type: "string" }, "author-run": { type: "string" }, verdict: { type: "string" }, reason: { type: "string" }, json: { type: "boolean" } },
  dispatch: {
    tier: { type: "string" },
    brief: { type: "string" },
    "brief-text": { type: "string" },
    label: { type: "string" },
    tag: { type: "string", multiple: true },
    timeout: { type: "string" },
    cwd: { type: "string" },
    mux: { type: "string" },
    detach: { type: "boolean" },
    worktree: { type: "boolean" },
    "no-worktree": { type: "boolean" },
    setup: { type: "boolean" },
    test: { type: "boolean" },
    task: { type: "string" },
  },
  wait: { for: { type: "string" } },
  resume: {
    brief: { type: "string" },
    "brief-text": { type: "string" },
    timeout: { type: "string" },
    mux: { type: "string" },
    detach: { type: "boolean" },
  },
  stop: { reason: { type: "string" } },
  status: { active: { type: "boolean" } },
  costs: {
    since: { type: "string" },
    tag: { type: "string", multiple: true },
    by: { type: "string" },
    json: { type: "boolean" },
  },
  tune: { "dry-run": { type: "boolean" }, json: { type: "boolean" }, set: { type: "string", multiple: true }, clear: { type: "string", multiple: true } },
  "balance-agents": { "dry-run": { type: "boolean" }, json: { type: "boolean" }, set: { type: "string", multiple: true }, clear: { type: "string", multiple: true } },
  ux: { summary: { type: "string" }, reply: { type: "string" }, json: { type: "boolean" } },
  config: {},
  configure: { json: { type: "boolean" }, hook: { type: "boolean" } },
  mcp: { worker: { type: "boolean" }, restart: { type: "boolean" } },
  workspace: { json: { type: "boolean" }, name: { type: "string" }, plan: { type: "string" } },
  inbox: { run: { type: "string" }, all: { type: "boolean" } },
  answer: { text: { type: "string" }, file: { type: "string" } },
  send: { kind: { type: "string" }, text: { type: "string" }, file: { type: "string" } },
  issue: {
    kind: { type: "string" }, title: { type: "string" }, body: { type: "string" }, "body-text": { type: "string" },
    severity: { type: "string" }, priority: { type: "string" }, state: { type: "string" }, limit: { type: "string" },
    parent: { type: "string" }, "blocked-by": { type: "string", multiple: true }, blocks: { type: "string" },
    label: { type: "string", multiple: true }, "add-label": { type: "string", multiple: true }, "remove-label": { type: "string", multiple: true },
    assignee: { type: "string", multiple: true }, "no-assignees": { type: "boolean" }, worktree: { type: "string" },
  },
  pr: {
    title: { type: "string" }, body: { type: "string" }, "body-file": { type: "string" },
    base: { type: "string" }, draft: { type: "boolean" }, replace: { type: "boolean" }, "no-closes": { type: "boolean" }, cwd: { type: "string" },
    interval: { type: "string" }, appear: { type: "string" }, timeout: { type: "string" },
    "dry-run": { type: "boolean" }, "user-requested": { type: "boolean" }, json: { type: "boolean" },
  },
  queue: {
    "report-to": { type: "string" }, pr: { type: "string" }, session: { type: "string" },
    state: { type: "string" }, "tested-tree": { type: "string" }, reason: { type: "string" }, json: { type: "boolean" },
    foreground: { type: "boolean" }, for: { type: "string" },
    qa: { type: "string" }, "base-tree": { type: "string" }, "qa-run-id": { type: "string" },
  },
  features: { json: { type: "boolean" } },
  session: { phase: { type: "string" }, session: { type: "string" }, prepare: { type: "string" }, outcome: { type: "string", multiple: true }, "outcomes-file": { type: "string" }, branch: { type: "string", multiple: true }, cursor: { type: "string" }, json: { type: "boolean" } },
  "bug-report": {
    run: { type: "string", multiple: true }, input: { type: "string" }, title: { type: "string" },
    summary: { type: "string" }, happened: { type: "string" }, repro: { type: "string" },
    expected: { type: "string" }, actual: { type: "string" }, severity: { type: "string" },
    "severity-reason": { type: "string" }, "comment-on": { type: "string" }, "dry-run": { type: "boolean" }, "confirm-digest": { type: "string" },
  },
  task: {
    issue: { type: "string" }, file: { type: "string" }, all: { type: "boolean" }, json: { type: "boolean" },
    parent: { type: "string" }, body: { type: "string" }, dep: { type: "string", multiple: true },
    state: { type: "string" }, assignee: { type: "string" }, unassign: { type: "boolean" },
    top: { type: "boolean" }, note: { type: "string" }, title: { type: "string" },
  },
  _run: {},
  _lease: { pid: { type: "string" } },
  lease: { "tool-use-id": { type: "string" }, kind: { type: "string" }, attach: { type: "string" } },
  _sample: { kind: { type: "string" }, index: { type: "string" }, artifact: { type: "string" }, run: { type: "string" }, attempt: { type: "string" }, checkout: { type: "string" }, "load-threshold": { type: "string" }, "load-trail": { type: "string" } },
  "_lease-wait": {},
  "_queue-drive": { id: { type: "string" } },
  _serve: {},
  "_serve-host": {},
  "_mcp-daemon": {},
  _proxy: {},
  "_agent-event": { detail: { type: "string" }, "detail-from-stdin": { type: "boolean" } },
  "_pr-poll": {
    repo: { type: "string" }, pr: { type: "string" }, head: { type: "string" },
    interval: { type: "string" }, appear: { type: "string" }, "log-prefix": { type: "string" },
    "rerun-after": { type: "string", multiple: true }, "until-merged": { type: "boolean" },
  },
};

export type Parsed = {
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  positionals: string[];
};

export const isCommand = (cmd: string): boolean => Object.hasOwn(SPECS, cmd);

/** Parses a command's flags strictly; an unknown flag or missing value is a UsageError. */
export function parseCommand(cmd: string, argv: string[]): Parsed {
  const spec = SPECS[cmd];
  if (!spec) throw new UsageError(`unknown command ${cmd}`);
  try {
    const { values, positionals } = parseArgs({ args: argv, options: spec, allowPositionals: true, strict: true });
    if (cmd === "session" && positionals[0] === "restart") {
      const branches = (values.branch as string[] | undefined) ?? [];
      if (new Set(branches).size !== branches.length) throw new UsageError("duplicate --branch");
      if (values.phase !== undefined || values.session !== undefined || values.prepare !== undefined || values.outcome !== undefined || values["outcomes-file"] !== undefined)
        throw new UsageError("session restart accepts only --branch, --cursor and --json");
    }
    return { values, positionals };
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
}

/** `--tag k=v` (repeatable) into a record. */
export function parseTags(tags: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of (tags as string[] | undefined) ?? []) {
    const i = t.indexOf("=");
    if (i < 1) throw new UsageError(`bad --tag ${t}; use k=v`);
    out[t.slice(0, i)] = t.slice(i + 1);
  }
  return out;
}

/** `--mux none|cmux|herdr`, or undefined to leave it to the config. */
export function parseMux(v: unknown): MuxName | undefined {
  if (v === undefined) return undefined;
  if (v !== "none" && v !== "cmux" && v !== "herdr") throw new UsageError(`bad --mux ${String(v)}; use none, cmux or herdr`);
  return v;
}

/** A non-negative number flag. */
export function parseNumber(name: string, v: unknown): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (typeof v !== "string" || v.trim() === "" || !Number.isFinite(n) || n < 0) {
    throw new UsageError(`bad --${name} ${String(v)}; use a number`);
  }
  return n;
}
