import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { USAGE } from "../src/cli/args.ts";

const root = new URL("../plugin/skills/", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");
const stages = {
  prd: ["p1-discover", "p2-draft", "p3-review", "p4-approve", "p5-backlog", "p6-merge"],
  "feature-start": ["f1-design", "f2-ux", "f3-hld", "f4-qa-plan", "f5-plan", "f6-build", "f7-verify", "f8-finish", "task-path"],
};
const headings = ["Enter when", "Dispatch", "Check", "Gate", "On changes", "Exit"];

function markdownFiles(dir: string): string[] {
  return readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}${entry.name}`;
    return entry.isDirectory() ? markdownFiles(`${path}/`) : entry.name.endsWith(".md") ? [path] : [];
  });
}

function commandErrors(usage: string, body: string, file: string): string[] {
  const errors: string[] = [];
  const commands = new Set([...usage.matchAll(/^  ([a-z][\w-]*)\b/gm)].map((match) => match[1]));
  const featureEntry = usage.match(/^  feature (.+)$/m)?.[1] ?? "";
  const feature = new Set(featureEntry.split(/ \| /).map((part) => part.match(/^[a-z][\w-]*/)?.[0]).filter(Boolean));
  const issue = new Set([...usage.matchAll(/^  issue ([a-z][\w-]*(?:\|[a-z][\w-]*)?)/gm)]
    .flatMap((match) => match[1]!.split("|")));
  for (const match of body.matchAll(/`maestro ([\w-]+)(?: ([\w-]+))?[^`]*`/g)) {
    const [, command, sub] = match;
    if (!commands.has(command)) errors.push(`${file}: unknown maestro ${command}`);
    if (command === "feature" && (!sub || !feature.has(sub))) errors.push(`${file}: unknown maestro feature ${sub}`);
    if (command === "issue" && sub && !issue.has(sub)) errors.push(`${file}: unknown maestro issue ${sub}`);
    if (command === "config" && sub !== "check") errors.push(`${file}: unknown maestro config ${sub}`);
  }
  return errors;
}

test("workflow skills name every stage file and each stage has the required sections", () => {
  for (const [skill, names] of Object.entries(stages)) {
    const body = read(`${skill}/SKILL.md`);
    assert.match(body, /^---\nname: .+\ndescription: Use when /);
    for (const name of names) {
      const path = `${skill}/stages/${name}.md`;
      assert.ok(body.includes(`stages/${name}.md`), `${skill} does not name ${path}`);
      const stage = read(path);
      assert.deepEqual([...stage.matchAll(/^## (.+)$/gm)].map((match) => match[1]), headings, path);
      assert.ok(stage.trim().split("\n").length < 60, `${path} exceeds 59 lines`);
    }
    assert.deepEqual(markdownFiles(`${skill}/stages/`).sort(), names.map((name) => `${skill}/stages/${name}.md`).sort());
  }
});

test("skill CLI commands and MCP tool names exist in the checked-in interfaces", () => {
  const files = markdownFiles("");
  const mcp = new URL("../src/mcp/", import.meta.url);
  const tools = readdirSync(mcp).filter((name) => name.endsWith(".ts")).map((name) => readFileSync(new URL(name, mcp), "utf8")).join("\n");
  for (const file of files) {
    const body = read(file);
    assert.deepEqual(commandErrors(USAGE, body, file), []);
    for (const match of body.matchAll(/\b(?:feature|issue)_(?!tracker\b)[a-z_]+\b/g)) {
      assert.ok(tools.includes(`registerTool("${match[0]}"`), `${file}: unknown MCP tool ${match[0]}`);
    }
  }
});

test("S2: tune is the sole budget tuning skill and explains preview and confirmation", () => {
  const body = read("tune/SKILL.md");
  assert.equal(existsSync(new URL("balance-agents/", root)), false);
  assert.match(body, /^---\nname: tune\ndescription: Use when /);
  assert.match(body, /maestro tune/);
  for (const column of ["runtime", "source", "window", "used", "resets in", "R (%/day)", "current share", "new share"])
    assert.ok(body.includes(column), `missing table column ${column}`);
  assert.match(body, /tune \{ dry_run: true \}/);
  assert.match(body, /AskUserQuestion/);
  assert.match(body, /billing\.<rt>\.budget/);
  assert.match(body, /no subscription runtimes configured/);
  assert.match(body, /source: none/);
  const agents = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
  assert.match(agents, /maestro:begin[^\n]*rules=[^\n]*\btune\b/);
  assert.match(agents, /^### Budget tuning$/m);
});

test("S13: setup documentation explains tune, Grok refresh, staleness, and budget routing", () => {
  const setup = readFileSync(new URL("../docs/setup.md", import.meta.url), "utf8");
  assert.match(setup, /maestro tune/);
  assert.match(setup, /grok.*live probe|live probe.*grok/i);
  assert.match(setup, /configured.*fallback|fallback.*configured/i);
  assert.match(setup, /six hours|6 hours|6h/i);
  assert.match(setup, /budget R:/);
});

test("feature subcommands must occur in the feature usage entry", () => {
  const withoutFeatureStart = USAGE.replace(/feature start REF(?: \[[^\]]+\])? \|/, "feature resolve REF |");
  assert.deepEqual(commandErrors(withoutFeatureStart, "`maestro feature start F1`", "fixture.md"), ["fixture.md: unknown maestro feature start"]);
});

test("BMad hand-offs pass report_to", () => {
  assert.match(read("prd/SKILL.md"), /report_to/);
  assert.match(read("ux-review/SKILL.md"), /report_to/);
  assert.match(read("feature-start/SKILL.md"), /--report-to|report_to/);
});

test("PRD, feature-start, and UX-review skills link to the rendered docs browser and raw source", () => {
  for (const skill of ["prd", "feature-start", "ux-review"]) {
    const body = read(`${skill}/SKILL.md`);
    assert.match(body, /<serve url>\/docs\//, skill);
    assert.match(body, /\?raw/, skill);
  }
});

test("pull-request skill reports the merge sha from pr_watch's result, not from git fetch", () => {
  const body = read("pull-request/SKILL.md");
  assert.match(body, /\{verdict, pr, url,?\s*\n?\s*head, checks, pending, review_decision, merge_sha\}/);
  assert.match(body, /merged.*<merge_sha>/);
  assert.doesNotMatch(body, /merge sha from\s*\n?\s*`git fetch origin`/);
});

test("pull-request skill enqueues after green checks", () => {
  const body = read("pull-request/SKILL.md");
  assert.match(body, /merge_queue_enqueue/);
});

test("S13: kickoff and wrapup skills implement the three-phase cursor and SAFE protocol", () => {
  for (const name of ["kickoff", "wrapup"]) {
    const path = `${name}/SKILL.md`;
    assert.ok(existsSync(new URL(path, root)), `${path} exists`);
    assert.match(read(path), new RegExp(`^---\\nname: ${name}\\ndescription: Use when `));
  }
  const kickoff = read("kickoff/SKILL.md");
  assert.match(kickoff, /maestro session kickoff/);
  assert.match(kickoff, /next/); assert.match(kickoff, /busy/);
  const wrapup = read("wrapup/SKILL.md");
  for (const phase of ["prepare", "finalize", "summary"]) assert.match(wrapup, new RegExp(phase));
  for (const token of ["ListAgents", "SendMessage", "notify_when_idle", "SAFE:", "idle", "timeout", "unreachable", "outcome map", "prepare seq", "next", "busy"])
    assert.ok(wrapup.includes(token), `wrapup skill is missing ${token}`);
  const tools = readFileSync(new URL("../src/mcp/tools.ts", import.meta.url), "utf8");
  assert.match(tools, /registerTool\("session_kickoff"/);
  assert.match(tools, /registerTool\("session_wrapup"/);
});

test("S5: restart skill and setup docs explain paging, idle policy, reasons, and supported mux", () => {
  assert.ok(existsSync(new URL("restart/SKILL.md", root)), "restart skill exists");
  const skill = read("restart/SKILL.md");
  for (const text of ["maestro session restart", "--branch", "--cursor", "busy", "waiting", "unknown", "cmux", "none", "next"])
    assert.ok(skill.includes(text), `restart skill is missing ${text}`);
  const setup = readFileSync(new URL("../docs/setup.md", import.meta.url), "utf8");
  assert.match(setup, /maestro session restart/);
  assert.match(setup, /Herdr-only|Herdr only/i);
  assert.match(setup, /replacement pane/i);
  assert.match(setup, /absent session id/i);
  assert.match(setup, /worker.*(?:preserv|untouched)|(?:preserv|untouched).*worker/i);
});

test("S13: feature workflow skills explain shared serve registration and legacy tab cleanup", () => {
  for (const skill of ["start", "feature-start"]) {
    const body = read(`${skill}/SKILL.md`);
    assert.match(body, /shared.*serve host|serve host.*shared/i, skill);
    assert.match(body, /no mux|without.*mux/i, skill);
    assert.doesNotMatch(body, /open.*serve tab|serve tab.*open/i, skill);
  }
});

test("pr-merge skill prefers the queue when it is needed", () => {
  const body = read("pr-merge/SKILL.md");
  assert.match(body, /merge_queue_enqueue/);
});

test("ux-review skill uses proxy annotations for mockups and the running app", () => {
  const body = read("ux-review/SKILL.md");
  assert.doesNotMatch(body, /--live|ux wait|ux_wait|feedback box|feedback_through/i);
  assert.match(body, /maestro serve`/);
  assert.match(body, /maestro serve --proxy http:\/\/127\.0\.0\.1:<MAESTRO_PORT>\/ --slug <slug>/);
  assert.match(body, /http:\/\/127\.0\.0\.1:<MAESTRO_PROXY_PORT>\/ux\/<slug>\//);
  assert.match(body, /maestro serve --proxy/);
  assert.match(body, /\.env\.worktree/);
  assert.match(body, /maestro serve --stop/);
  assert.match(body, /ux follow <slug>/);
  assert.match(body, /Monitor/);
  assert.match(body, /ux_annotations/);
  assert.match(body, /ux_address/);
  assert.match(body, /url, selector, snippet, box, viewport and text/);
  assert.match(body, /CSP/);
  assert.match(body, /nonce/);
  assert.match(body, /connect-src/);
  assert.match(body, /AskUserQuestion/);
});

test("dev and ux-designer briefs mention live annotations", () => {
  for (const path of ["../../agents/dev.md", "../../agents/ux-designer.md"]) {
    const body = readFileSync(new URL(path, root), "utf8");
    assert.match(body, /live annotation/i, path);
    assert.match(body, /selector/, path);
    assert.match(body, /snippet/, path);
  }
});

test("dev role reads stage docs only when the brief names a docs folder; bug fixes work from the brief and linked issue (#164)", () => {
  const dev = readFileSync(new URL("../../agents/dev.md", root), "utf8");
  assert.match(dev, /When the brief names a `<folder>`[^\n]*plan\.md/);
  assert.doesNotMatch(dev, /^Read the complete `### Task N/m);
  assert.match(dev, /no (?:docs )?folder[^\n]*(?:bug|linked issue)/i);
  assert.match(dev, /never ask for stage docs/i);
});

test("S9: merge-queue skill reports ready for human merge then waits with pr_watch until merged", () => {
  const body = read("merge-queue/SKILL.md");
  assert.match(body, /awaiting_human_merge/);
  assert.match(body, /ready for human merge/);
  assert.match(body, /pr_watch\s*\{until:\s*"merged"\}/);
});

/** Blank-line-delimited paragraphs, so a proximity check can require two phrases in the same block rather than anywhere in the whole document. */
function paragraphs(body: string): string[] {
  return body.split(/\n\s*\n/);
}

function paragraphsMatching(body: string, re: RegExp): string[] {
  return paragraphs(body).filter(p => re.test(p));
}

test("S10: pull-request and pr-merge skills branch on all four merge_queue x auto_merge combinations", () => {
  for (const skill of ["pull-request", "pr-merge"]) {
    const body = read(`${skill}/SKILL.md`);
    assert.match(body, /merge_queue/, skill);
    assert.match(body, /auto_merge/, skill);
    assert.match(body, /ready for human merge/, skill);
    assert.match(body, /pr_watch\s*\{until:\s*"merged"\}/, skill);
    // Human may force it; the calling agent must never be told to pass the flag itself.
    assert.match(body, /human[^.\n]*(?:--user-requested|user_requested)/i, skill);
    assert.doesNotMatch(body, /\bcall(?:s|ing)?\b[^.\n]*pr_merge[^.\n]*user_requested:\s*true/i, skill);
    assert.doesNotMatch(body, /pass\s+--user-requested/i, skill);

    // Each auto_merge: false block's own paragraph (not merely the document somewhere) must name
    // the human hand-off and the pr_watch wait together, so the outcome sits next to its condition.
    const offBlocks = paragraphsMatching(body, /auto_merge[^.\n]*(?:off|false|disabled)/i);
    assert.ok(offBlocks.length > 0, `${skill}: no paragraph ties auto_merge off to its own outcome`);
    assert.ok(offBlocks.some(p => /ready for human merge/i.test(p) && /pr_watch\s*\{until:\s*"merged"\}/.test(p)),
      `${skill}: an auto_merge:false paragraph must itself report "ready for human merge" and wait with pr_watch`);
    // That same off-paragraph must never also hand off to GitHub's queue (that is the on case's outcome).
    assert.ok(offBlocks.every(p => !/gh pr merge --auto/.test(p)),
      `${skill}: an auto_merge:false paragraph must not also instruct the GitHub --auto hand-off`);
  }
});

test("S13: pull-request and pr-merge skills hand off to GitHub's native queue or to a human depending on auto_merge, each paired with its own condition", () => {
  for (const skill of ["pull-request", "pr-merge"]) {
    const body = read(`${skill}/SKILL.md`);
    assert.match(body, /gh pr merge --auto/, skill);
    assert.match(body, /ready for human merge/, skill);

    // auto_merge on + GitHub queue detected: the --auto hand-off lives in the same paragraph as the "on" condition.
    const onBlocks = paragraphsMatching(body, /auto_merge[^.\n]*\b(on|true|enabled)\b/i);
    assert.ok(onBlocks.some(p => /gh pr merge --auto/.test(p) && /pr_watch\s*\{until:\s*"merged"\}/.test(p)),
      `${skill}: an auto_merge:on paragraph must itself name the gh pr merge --auto hand-off and the pr_watch wait`);

    // auto_merge off + GitHub queue detected: still "ready for human merge", never the GitHub hand-off, in the same paragraph.
    const offBlocks = paragraphsMatching(body, /auto_merge[^.\n]*(?:off|false|disabled)/i);
    assert.ok(offBlocks.some(p => /ready for human merge/i.test(p)),
      `${skill}: an auto_merge:off paragraph must itself report "ready for human merge"`);
    assert.ok(offBlocks.every(p => !/gh pr merge --auto/.test(p)),
      `${skill}: an auto_merge:off paragraph must never also hand off to GitHub's queue`);
  }
});

test("f8-finish and p6-merge exit through the pull-request finish flow", () => {
  for (const path of ["feature-start/stages/f8-finish.md", "prd/stages/p6-merge.md"]) {
    const body = read(path);
    assert.match(body, /pr_watch.*until.*merged/, path);
    assert.match(body, /remove_worktree/, path);
  }
  assert.match(read("feature-start/stages/f8-finish.md"), /issue_update/);
});
