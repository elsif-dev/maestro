# Maestro idea skill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the `maestro:idea` plugin skill, which runs a creative ideation conversation and hands the concept to the `/prd` track.

**Architecture:** A prose skill at `plugin/skills/idea/SKILL.md`, pinned by a test that reads it. The skill writes a concept file under the main checkout's gitignored `.maestro/runs/ideas/` and calls `start_work` with the bmad spec's kickoff. No TypeScript source changes.

**Tech Stack:** Markdown skill, `node:test` with `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-idea-design.md`

## Global Constraints

- Node `>=24.16`, ESM; tests are erasable TypeScript, and relative imports end in `.ts`.
- No new dependencies.
- Kickoff string, exactly: `/prd <slug>, continuing a hand-off.`
- Branch: `prd/<slug>`. Concept path: `<main>/.maestro/runs/ideas/<yyyy-mm-dd>-<slug>.md`.
- Every user question goes through AskUserQuestion, one per message, with the recommended option first.
- The skill credits superpowers' brainstorming skill as inspiration and copies no text from it.
- Do not edit `src/worktree/`, `.maestro/worktrees/feat-bmad-feature-workflow`, or the "Begin work with…" paragraph of `plugin/skills/start/SKILL.md` (other branches touch them).

## Review Focus

- A slug whose `prd/<slug>` branch already exists: the skill must refuse it and propose another before writing anything.
- The skill run from a linked worktree rather than the main checkout: the concept still lands in the main checkout's `.maestro/runs/ideas/` (via `--git-common-dir`), not the worktree's.
- `start_work` returning a `command` instead of `"started"`: the skill gives the user the command and the concept path.
- Parking and then resuming with `/maestro:idea <path>`: Draft becomes Approved on hand-off, with no duplicate file.
- The user rejecting the concept in phase 6: the skill loops back to Diverge or edits, and never hands off without approval.

The test in Task 1 pins the strings behind each of these. The reviewer checks the prose for the behaviour.

---

### Task 1: Failing skill test

**Role:** `dev`

**Files:**
- Create: `test/skills/idea.test.ts`

**Interfaces:**
- Produces: the assertions Task 2's `plugin/skills/idea/SKILL.md` must satisfy.

- [ ] **Step 1: Write `test/skills/idea.test.ts`.** It reads `../../plugin/skills/idea/SKILL.md` and `../../.gitignore` via `new URL(..., import.meta.url)`, like `test/smoke.test.ts`. Tests:
  - `frontmatter names the skill`: the file starts with `---\n`; the frontmatter has the line `name: idea` and a `description:` line with nonempty text.
  - `hands off with the bmad kickoff`: includes `start_work`, `prd/<slug>` and `/prd <slug>, continuing a hand-off.`
  - `writes the concept under runs/ideas`: includes `.maestro/runs/ideas/` and `--git-common-dir`.
  - `concept template has every section`: includes each of `## Concept (from maestro:idea)`, `**Pitch:**`, `### Problem`, `### Who it's for`, `### The idea`, `### What makes it remarkable`, `### Smallest valuable version`, `### Outcomes`, `### Not doing`, `### Directions considered`, `### Risks`, `### Settled vs. open for P1`, `**Settled:**`, `**Open:**`, `**Status:**`, `**Slug:**`.
  - `names every phase`: includes `Spark`, `Ground`, `Diverge`, `Remarkable`, `Converge`, `Concept`.
  - `asks through AskUserQuestion`: includes `AskUserQuestion`.
  - `checks the slug's branch`: includes `refs/heads/prd/<slug>`.
  - `credits superpowers brainstorming`: matches `/superpowers/i` and `/brainstorming/i`.
  - `runs dir is gitignored`: `.gitignore` has a line `.maestro/runs/`.
- [ ] **Step 2: Run it and check it fails.** Run `node --test test/skills/idea.test.ts`. Expected: FAIL with ENOENT for `plugin/skills/idea/SKILL.md`, while `runs dir is gitignored` passes.
- [ ] **Step 3:** The controller commits.

### Task 2: The idea skill and its wiring

**Role:** `tech-writer`

**Files:**
- Create: `plugin/skills/idea/SKILL.md`
- Modify: `plugin/skills/start/SKILL.md` (append one closing paragraph)
- Modify: `plugin/.claude-plugin/plugin.json` (`"version": "0.2.0"`)
- Modify: `docs/setup.md`, the "## Claude Code" section

**Interfaces:**
- Consumes: Task 1's assertions.

- [ ] **Step 1: Write `plugin/skills/idea/SKILL.md`.**
  - Frontmatter: `name: idea`, and a description of when to use it: "Use when someone has a raw product or feature idea to explore creatively and shape into a concept before writing a PRD."
  - Body, following the spec's sections "The conversation", "The concept file" and "The hand-off":
    - the rules;
    - the six phases, with each phase's moves and the Diverge lenses;
    - Resume;
    - the slug rule with `git show-ref --verify refs/heads/prd/<slug>`;
    - the main-checkout rule with `git rev-parse --path-format=absolute --git-common-dir`;
    - the concept template, verbatim from the spec;
    - the ending question (start the PRD now, park, keep exploring);
    - the hand-off steps with the exact kickoff;
    - the report, which always names the concept path.
  - One line crediting superpowers' brainstorming skill.
  - Match the plain, imperative style of `plugin/skills/start/SKILL.md` and keep it under about 150 lines.
- [ ] **Step 2:** Append to `plugin/skills/start/SKILL.md` one final paragraph: a raw idea that still needs shaping goes to `maestro:idea` first. Leave the existing paragraphs unchanged.
- [ ] **Step 3:** Set `plugin/.claude-plugin/plugin.json` `version` to `0.2.0`. Do not change `package.json`.
- [ ] **Step 4:** In `docs/setup.md` "## Claude Code", after the `--plugin-dir` block, add a short paragraph:
  - it lists the plugin skills (`maestro-dispatch`, `start`, `configure`, `ports`, `idea`), with `idea` described in one clause;
  - it notes that an installed plugin is a snapshot, refreshed with `claude plugin update maestro@maestro` after a version bump.
- [ ] **Step 5: Verify.** Run `npm test && npm run typecheck`. Expected: all pass, including `test/skills/idea.test.ts`.
- [ ] **Step 6:** The controller commits.
