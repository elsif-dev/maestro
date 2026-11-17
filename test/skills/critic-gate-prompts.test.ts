import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

function reviseParagraph(): string {
  const body = critic();
  const paragraph = body.split(/\n\s*\n/).find((part) => /(?:^|\n)\s*(?:[-*]\s*)?`?revise`?(?:\s|:|\b)/i.test(part));
  assert.ok(paragraph, "critic-gate.md: missing revise paragraph");
  return paragraph;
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
  const actionLine = (action: string): RegExp =>
    new RegExp(`^(?:[-*]\\s*|#{2,4}\\s*|\\|\\s*)(?:\\*\\*|\\x60)?${action}(?:\\*\\*|\\x60)?(?:\\s|:|\\||—|-)`, "m");
  const entry = (action: string): string => {
    const start = body.search(actionLine(action));
    assert.ok(start >= 0, `critic-gate.md: missing ${action} action entry`);
    const rest = body.slice(start + 1);
    const next = ["wait", "revise", "resubmit", "approved", "escalate", "human_path"]
      .map((other) => rest.search(actionLine(other))).filter((at) => at >= 0);
    return body.slice(start, next.length ? start + 1 + Math.min(...next) : undefined);
  };
  const escalation = entry("escalate");
  const human = entry("human_path");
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
    const callsGate = /\bcall\b[^\n]*(?:feature gate|feature_gate)(?!-verdict|_verdict)/i.test(line);
    const forbidsGate = /\b(?:do not|don't|never|no|without)\b[^\n]*\bcall\b/i.test(line);
    assert.ok(!callsGate || forbidsGate, "changes-requested must not call feature gate before the human-path re-ask");
  }
  assert.doesNotMatch(direct, /\bdispatch\b[^\n]*\b(?:architect|reviewer)\b/i);
  assert.match(loop, /(?:no|without|never)[^\n]*critic round/i);
});

const guarded: readonly (readonly [string, string])[] = [
  ["plugin/skills/idea/SKILL.md", "4b512e149f5545badcde2ed7cff4886c5ef29cdd339db57bc54fafba3f1f0afb"],
  ["plugin/skills/prd/SKILL.md", "f18e41c74b1490eae9032969e815005b96afaa6a8d55743baefaacee61fa5c58"],
  ["plugin/skills/prd/stages/p1-discover.md", "eaf5056a33e539e6e9ab3b7f0efd2903e74dbe081fc119291a854426663980a3"],
  ["plugin/skills/prd/stages/p2-draft.md", "bb5f26b4a89b8e8865e69009567c07010bba70f7b2d098a1b200d32b2e88b217"],
  ["plugin/skills/prd/stages/p3-review.md", "d14afc8b0ff73b1687f611907ca9e10913b9585c287f7d4332556d96c5c31f01"],
  ["plugin/skills/prd/stages/p4-approve.md", "42c355b9f789818eac3effb4e4bbbde92f674830bd064eb470b6571038fe6cda"],
  ["plugin/skills/prd/stages/p5-backlog.md", "fdf376eddb214e3e8812d5373ae85c98a7b09382f7d7037f5e93fe383eaede89"],
  ["plugin/skills/prd/stages/p6-merge.md", "117f71d96236babd3f85d596daa53401779e1529fd1dea52df6a1c86b24d2c1e"],
  ["plugin/skills/signoff/SKILL.md", "f82cc3ff3dd9e7382be253906cdd6c63134ff5fc77b7ed6b25cf70c5e067dbd6"],
  ["plugin/skills/pr-merge/SKILL.md", "3985ccd9c7e51686393a70c29dedb6e4e8ee5e26db938890afaeff7d967a3c38"],
  ["plugin/skills/merge-queue/SKILL.md", "9b67cfbe738e724b18908d50032a1956bdc66f1669b01b422a1be2b744d00db1"],
  ["plugin/skills/feature-start/stages/f8-finish.md", "13729ee7ab87a1ca80e335c9cee0981a179dec28b103d6724221a1a432b899b1"],
];

function markdownFiles(dir: string): string[] {
  return readdirSync(new URL(dir, skills), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}${entry.name}`;
    return entry.isDirectory() ? markdownFiles(`${path}/`) : entry.name.endsWith(".md") ? [`plugin/skills/${path}`] : [];
  });
}

test("F4 S12 guarded prompts hash-match their pre-change (46cc924) content", () => {
  const actual = ["idea", "prd", "signoff", "pr-merge", "merge-queue"].flatMap((dir) => markdownFiles(`${dir}/`));
  actual.push("plugin/skills/feature-start/stages/f8-finish.md");
  assert.deepEqual(actual.sort(), guarded.map(([path]) => path).sort(), "guarded prompt file inventory changed");
  for (const [path, expected] of guarded) {
    const digest = createHash("sha256").update(readSkill(path.slice("plugin/skills/".length))).digest("hex");
    assert.equal(digest, expected, `${path}: hash changed; update the stored hash only for an intentional edit outside this feature`);
  }
});
