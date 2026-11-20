import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const skills = new URL("../../plugin/skills/", import.meta.url);
const readSkill = (path: string): string => readFileSync(new URL(path, skills), "utf8");
const stage = (name: string): string => readSkill(`feature-start/stages/${name}.md`);
const critic = (): string => {
  const path = new URL("feature-start/critic-gate.md", skills);
  assert.ok(existsSync(path), "feature-start/critic-gate.md is missing");
  return readFileSync(path, "utf8");
};

function section(body: string, heading: string): string {
  const match = body.match(new RegExp(`^## ${heading}\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m"));
  assert.ok(match, `missing ${heading} section`);
  return match[1]!;
}

function fallback(file: string, kind: string, question: string, approve: string): void {
  const gate = section(stage(file), "Gate");
  const lines = gate.split("\n");
  const asked = lines.findIndex((line) => line.includes(question));
  assert.ok(asked >= 0, `${file}: missing pinned question`);
  assert.match(lines[asked]!, /AskUserQuestion/);
  assert.ok(lines[asked]!.includes(approve) && lines[asked]!.includes("Request changes"), `${file}: pinned options changed`);
  const before = lines.slice(0, asked);
  const opened = before.findLastIndex((line, index) =>
    /open_page|maestro open/.test(line) && before.slice(index, index + 4).some((near) => near.includes(`kind: '${kind}'`)));
  assert.ok(opened >= 0 && asked - opened <= 4, `${file}: open_page for ${kind} must be within four lines before the question`);
  assert.ok(before.slice(opened, asked).some((line) => /\b(print|show|give|present|include|report)\b.*\b(url|link)\b/i.test(line)), `${file}: print the returned URL before the question`);
  assert.ok(before.some((line) => /maestro feature gate|feature_gate/.test(line)), `${file}: call feature gate before the fallback`);
  assert.ok(before.some((line) => line.includes("unlisted_stage")), `${file}: branch on unlisted_stage before the fallback`);
}

function optedIn(file: string, question: string): string {
  const gate = section(stage(file), "Gate");
  const otherwise = gate.search(/otherwise,? follow `critic-gate\.md`/i);
  assert.ok(otherwise >= 0, `${file}: missing otherwise, follow critic-gate.md branch`);
  assert.ok(gate.slice(0, otherwise).includes(question), `${file}: fallback question must precede the otherwise branch`);
  const opted = gate.slice(otherwise);
  assert.ok(!opted.includes(question), `${file}: opted-in branch repeats the fallback question`);
  assert.ok(!opted.includes("unlisted_stage"), `${file}: opted-in branch repeats unlisted_stage`);
  return opted;
}

function architectDispatch(body: string): void {
  const dispatch = section(body, "Dispatch");
  assert.match(dispatch, /architect.*independent.*review|independent.*review.*architect/i);
  assert.match(dispatch, /reviews:\s*<[^>]*run[_ -]?id[^>]*>/i);
  assert.doesNotMatch(dispatch, /unlisted_stage/);
}

test("F4 S1 f3-hld.md keeps the pinned architecture fallback verbatim", () => {
  fallback("f3-hld", "architecture", "Approve this architecture?", "Approve architecture (Recommended)");
});

test("F4 S2 f3-hld.md defers to critic-gate.md and skips the question when the gate returns anything else", () => {
  optedIn("f3-hld", "Approve this architecture?");
});

test("F4 S3 f4-qa-plan.md keeps the pinned QA-plan fallback verbatim", () => {
  fallback("f4-qa-plan", "qa-plan", "Approve this QA plan and its scenario coverage?", "Approve QA plan (Recommended)");
});

test("F4 S4 f4-qa-plan.md defers to critic-gate.md and skips the question when the gate returns anything else", () => {
  optedIn("f4-qa-plan", "Approve this QA plan and its scenario coverage?");
});

test("F4 S5 f5-plan.md's unlisted_stage branch dispatches reviewer and keeps the pinned feedback fallback verbatim", () => {
  const body = stage("f5-plan");
  architectDispatch(body);
  const gate = section(body, "Gate");
  const split = gate.indexOf("unlisted_stage");
  assert.ok(split >= 0, "f5-plan.md: missing unlisted_stage fallback");
  const fallbackGate = gate.slice(split, gate.search(/otherwise,? follow `critic-gate\.md`/i) < 0 ? undefined : gate.search(/otherwise,? follow `critic-gate\.md`/i));
  assert.match(fallbackGate, /dispatch[^\n]*reviewer[^\n]*reviews:\s*<[^>]*run[_ -]?id[^>]*>/i);
  assert.ok(fallbackGate.indexOf("reviewer") < fallbackGate.indexOf("Any changes before the reviewed plan is approved?"), "f5-plan.md: reviewer dispatch must precede feedback ask");
  fallback("f5-plan", "plan", "Any changes before the reviewed plan is approved?", "Proceed with plan (Recommended)");
  assert.match(fallbackGate, /feedback check[^\n]*not a required/i);
});

test("F4 S6 f5-plan.md's opted-in branch keeps architect, skips the unconditional reviewer dispatch, and skips the feedback question", () => {
  const body = stage("f5-plan");
  architectDispatch(body);
  assert.doesNotMatch(section(body, "Dispatch"), /\b(?:dispatch|ask)\b[^\n]*\breviewer\b/i);
  const opted = optedIn("f5-plan", "Any changes before the reviewed plan is approved?");
  assert.doesNotMatch(opted, /\bdispatch\b[^\n]*\breviewer\b/i);
  const check = section(body, "Check");
  assert.match(check, /review[^\n]*architect[^\n]*report|architect[^\n]*report[^\n]*review/i);
  assert.doesNotMatch(check, /both reports/i);
  for (const line of check.split("\n")) {
    if (/reviewer[^\n]*report|report[^\n]*reviewer/i.test(line)) assert.match(line, /unlisted_stage/);
  }
  const changes = section(body, "On changes");
  assert.doesNotMatch(changes, /both reviews/i);
  for (const line of changes.split("\n")) {
    if (/re-run[^\n]*reviewer|reviewer[^\n]*re-run/i.test(line)) assert.match(line, /unlisted_stage|critic-gate\.md/);
  }
});

test("F4 S7 critic-gate.md covers every GateResult action and GateError code read live from gate.ts and gate-error.ts", () => {
  const body = critic();
  const gate = readFileSync(new URL("../../src/feature/gate.ts", import.meta.url), "utf8");
  const union = gate.match(/type GateResult\s*=[\s\S]*?\n\);/);
  assert.ok(union, "GateResult union not found");
  const actions = [...union[0].matchAll(/action:\s*"(\w+)"/g)].map((match) => match[1]!);
  assert.ok(actions.length > 0, "GateResult has no actions");
  const errors = readFileSync(new URL("../../src/feature/gate-error.ts", import.meta.url), "utf8");
  const errorUnion = errors.match(/GateErrorCode\s*=[\s\S]*?;/);
  assert.ok(errorUnion, "GateErrorCode union not found");
  const codes = [...errorUnion[0].matchAll(/"(\w+)"/g)].map((match) => match[1]!);
  assert.ok(codes.length > 0, "GateErrorCode has no codes");
  for (const literal of [...actions, ...codes]) assert.match(body, new RegExp(`\\b${literal}\\b`), `critic-gate.md: missing ${literal}`);
});

function actionEntry(body: string, action: string): string {
  const actionLine = (name: string): RegExp =>
    new RegExp(`^(?:[-*]\\s*|#{2,4}\\s*|\\|\\s*)(?:\\*\\*|\\x60)?${name}(?:\\*\\*|\\x60)?(?:\\s|:|\\||—|-)`, "m");
  const start = body.search(actionLine(action));
  assert.ok(start >= 0, `critic-gate.md: missing ${action} action entry`);
  const rest = body.slice(start + 1);
  const next = ["wait", "revise", "resubmit", "approved", "escalate", "human_path", "pre_opt_in_ask"]
    .map((other) => rest.search(actionLine(other))).filter((at) => at >= 0);
  const heading = rest.search(/^#{1,6}\s/m);
  if (heading >= 0) next.push(heading);
  return body.slice(start, next.length ? start + 1 + Math.min(...next) : undefined);
}

function reviseParagraph(): string {
  return actionEntry(critic(), "revise");
}

test("F4 S8 critic-gate.md treats a failure_reason-only revise exactly like a blocking revise", () => {
  const paragraph = reviseParagraph();
  assert.match(paragraph, /blocking_findings/);
  assert.match(paragraph, /failure_reason/);
  assert.match(paragraph, /(?:resume|give)[\s\S]*maestro feature check[\s\S]*(?:feature gate|feature_gate)/i);
  assert.equal([...paragraph.matchAll(/maestro feature check/g)].length, 1, "revise must have one re-check path");
});

test("F4 S9 critic-gate.md's revise step resumes the author, re-checks, and re-gates with a new author run id", () => {
  assert.match(reviseParagraph(), /(?:resume|give)[\s\S]*maestro feature check[\s\S]*(?:feature gate|feature_gate)[^\n]*(?:new|latest)[^\n]*author[^\n]*run[_ -]?id/i);
});

test("F4 S10 critic-gate.md's escalate and human_path steps reuse the stage's open_page and ask one pinned question each", () => {
  const body = critic();
  for (const field of ["author_position", "critic_position", "open_blocking_findings", "strongest_objection", "entry_reason"])
    assert.match(body, new RegExp(`\\b${field}\\b`), `critic-gate.md: missing ${field}`);
  const escalation = actionEntry(body, "escalate");
  const human = actionEntry(body, "human_path");
  for (const [action, text, question] of [
    ["escalate", escalation, "Approve this document after the critic escalation?"],
    ["human_path", human, "Approve this document on the human path?"],
  ] as const) {
    assert.ok(text.includes(question), `critic-gate.md: missing ${action} pinned question`);
    assert.match(text, /Approve \(Recommended\)/, `${action}: missing approval option`);
    assert.match(text, /Request changes/, `${action}: missing changes option`);
  }
  assert.match(escalation, /open_page|maestro open/, "escalate: reuse stage page");
  assert.match(escalation, /\bprint[^\n]*\bURL\b/i, "escalate: print URL");
  assert.ok((/open_page|maestro open/.test(human) && /\bprint[^\n]*\bURL\b/i.test(human)) || /same (?:page|ask)/i.test(human),
    "human_path: reuse the page and URL or explicitly refer to the escalation ask shape");
  assert.match(body, /(?:feature gate-verdict|feature_gate_verdict)[^\n]*--verdict approve[\s\S]*maestro feature approve/i);
});

test("F4 S11 critic-gate.md's request-changes path never starts another critic round", () => {
  const body = critic();
  const start = body.indexOf("--verdict changes-requested");
  assert.ok(start >= 0, "critic-gate.md: missing changes-requested verdict");
  const loop = body.slice(start);
  assert.match(loop, /--verdict changes-requested[\s\S]*resume[^\n]*author[\s\S]*maestro feature check[\s\S]*Approve this document on the human path\?/i);
  const reask = loop.indexOf("Approve this document on the human path?");
  const direct = loop.slice(0, reask);
  assert.doesNotMatch(direct, /Approve this document after the critic escalation\?/i);
  for (const line of direct.split("\n")) {
    const callsGate = /\bcall\b[^\n]*(?:feature gate|feature_gate)(?!-verdict|_verdict|-ask|_ask)/i.test(line);
    const forbidsGate = /\b(?:do not|don't|never|no|without)\b[^\n]*\bcall\b/i.test(line);
    assert.ok(!callsGate || forbidsGate, "changes-requested must not call feature gate before the human-path re-ask");
  }
  assert.doesNotMatch(direct, /\bdispatch\b[^\n]*\b(?:architect|reviewer)\b/i);
  assert.match(loop, /(?:no|without|never)[^\n]*critic round/i);
});

function markdownFiles(dir: string): string[] {
  return readdirSync(new URL(dir, skills), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}${entry.name}`;
    return entry.isDirectory() ? markdownFiles(`${path}/`) : entry.name.endsWith(".md") ? [`plugin/skills/${path}`] : [];
  });
}

test("F4 S12 guarded prompts contain no critic-gate vocabulary", () => {
  const guarded = ["idea", "prd", "signoff", "pr-merge", "merge-queue"].flatMap((dir) => {
    const files = markdownFiles(`${dir}/`);
    assert.ok(files.length > 0, `plugin/skills/${dir}/: no Markdown files found`);
    return files;
  });
  guarded.push("plugin/skills/feature-start/stages/f8-finish.md");
  for (const path of guarded) {
    const content = readSkill(path.slice("plugin/skills/".length));
    for (const token of ["feature gate", "feature_gate", "gate-verdict", "feature_gate_verdict", "critic-gate.md"]) {
      assert.ok(!content.includes(token), `${path}: contains forbidden token ${token}`);
    }
  }
});

test("F12 S12 shared gate prompt routes pre-opt-in asks through a matching human verdict without critic dispatch", () => {
  const body = critic();
  const action = actionEntry(body, "pre_opt_in_ask");
  for (const phrase of ["hld", "architecture", "qa-plan", "QA plan", "plan", "<document>",
    "This <document> was ready before this stage was opted in for critic review. Its existing ask stays with you.",
    "Approve this <document>, or request changes?", "feature gate-verdict", "feature approve",
    "This revised <document> is ready for your decision. The critic was not dispatched."])
    assert.match(action, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), `pre_opt_in_ask must include ${phrase}`);
  assert.match(action, /matching[\s\S]*verdict[\s\S]*feature approve/i);
  assert.doesNotMatch(action, /dispatch[^\n]*critic/i);
});

test("F5 S13 shared and stage prompts record gate-start immediately before every human ask", () => {
  const body = critic();
  for (const action of ["escalate", "human_path", "pre_opt_in_ask"]) {
    const text = actionEntry(body, action);
    const question = text.indexOf("AskUserQuestion");
    const ask = text.lastIndexOf("gate-ask", question);
    assert.ok(ask >= 0 && question - ask < 180, `${action}: gate-ask must immediately precede the person ask`);
  }
  const changed = body.slice(body.indexOf("--verdict changes-requested"));
  const reask = changed.indexOf("Approve this document on the human path?");
  assert.ok(reask >= 0);
  assert.ok(changed.slice(0, reask).includes("gate-ask"), "changes-requested re-ask must gate-ask first");
  const escalate = actionEntry(body, "escalate");
  const changedAt = escalate.indexOf("--verdict changes-requested");
  assert.ok(changedAt >= 0, "escalate: missing changes-requested verdict");
  const reaskAt = escalate.indexOf("ask directly with the human-path question below", changedAt);
  assert.ok(reaskAt >= 0, "escalate: missing human-path re-ask");
  const reaskGate = escalate.lastIndexOf("gate-ask", reaskAt);
  assert.ok(reaskGate > changedAt && reaskAt - reaskGate < 180, "escalate: changes-requested re-ask must gate-ask first");
  for (const name of ["f3-hld", "f4-qa-plan", "f5-plan"]) {
    const gate = section(stage(name), "Gate");
    const split = gate.indexOf("unlisted_stage");
    const ask = gate.indexOf("gate-ask", split);
    const question = gate.indexOf("AskUserQuestion", split);
    assert.ok(split >= 0 && ask >= split && question > ask, `${name}: unlisted fallback must gate-ask before its question`);
  }
  assert.match(body, /feature gate(?:-ask|\s+ask)|feature_gate_ask/);
});
