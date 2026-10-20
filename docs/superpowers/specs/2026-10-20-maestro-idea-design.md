# Maestro idea skill: design

Status: design approved in conversation 2026-10-20; awaiting written-spec
review. Feeds the PRD track of the BMad feature workflow
(`2026-10-20-maestro-bmad-feature-workflow-design.md`, on
`feat/bmad-feature-workflow`, not yet merged).

## Goal

`maestro:idea` turns a raw idea into a written concept through a creative
conversation with the user, then hands that concept to the PRD track
(`/prd`), whose analyst and PM produce a PRD for `maestro:start`.

It explores and expands the idea rather than collecting requirements. Its
techniques are inspired by superpowers' brainstorming skill (one question at
a time, multiple choice, write back an understanding, explore directions,
YAGNI), adapted from technical design to product ideation.

**Done means:**
- `plugin/skills/idea/SKILL.md` exists with `name: idea`;
- `test/skills/idea.test.ts` passes, with `npm test` and `npm run typecheck`
  green;
- the plugin version is bumped so `claude plugin update maestro@maestro`
  picks the skill up.

## Decisions taken in brainstorming

- **Flow:** diverge, then converge, in six phases (below).
- **Concept shape:** a one-line pitch, sections aligned with P1 Discover's
  checklist plus the creative output, and a "Settled vs. open for P1" split.
- **Hand-off:** the concept is written to a staging file in the main
  checkout's gitignored `.maestro/runs/ideas/`; `start_work` starts
  `prd/<slug>` with the bmad spec's exact kickoff; P1 Discover seeds its
  notes file from the staging file. A staging file avoids racing the PRD
  controller, which `start_work` launches in the same call that creates the
  worktree.
- **Ending:** on approval the skill asks: start the PRD now, park the
  concept, or keep exploring.

## Out of scope

- Technical or implementation design. That is the feature track's F1.
- Writing the PRD or its notes. P1 and P2 own those.
- Editing `feat/bmad-feature-workflow`. The one change it needs is listed
  below and proposed to its controller.

## The conversation

Invocation: `/maestro:idea [raw idea | path to a parked concept]`. It runs in
the current session, from any checkout.

Rules throughout:
- every question goes through AskUserQuestion, one per message, with options
  and the recommended one first;
- propose before asking: offer concrete candidates rather than open
  questions;
- "yes, and": build on what the user picks;
- no technical design or implementation talk.

| # | Phase | What happens |
|---|---|---|
| 1 | Spark | Restate the raw idea in one line; ask what excites the user about it. |
| 2 | Ground | One to three questions on the problem and who it is for. Write back an understanding that separates what the user said from assumptions, and invite correction. |
| 3 | Diverge | 3–5 variants, each tagged wild, bold or practical and naming its lens: an analogy from another domain, a flipped constraint, 10x or 1/10th scope, a different audience, or removing the obvious core. The user picks, combines, or asks for another round. |
| 4 | Remarkable | What would make someone tell a friend; offer two or three candidates. |
| 5 | Converge | The top three risks, the smallest valuable version, explicit non-goals (YAGNI), and a proposed slug. |
| 6 | Concept | Show the full concept; the user approves, edits, or goes back to Diverge. |

**Resume:** when the argument is a path to a parked concept, the skill
summarises it and asks: hand off now, keep exploring (back to Diverge), or
revise.

## The concept file

Path: `<main>/.maestro/runs/ideas/<date>-<slug>.md`, where `<main>` is the
parent of `git rev-parse --path-format=absolute --git-common-dir` and
`<date>` is `yyyy-mm-dd`. `.maestro/runs/` is gitignored and shared by every
worktree.

```
# Concept: <title>
**Status:** Draft | Approved
**Slug:** <slug>
**Date:** <yyyy-mm-dd>

## Concept (from maestro:idea)
**Pitch:** <one sentence>
### Problem
### Who it's for
### The idea
### What makes it remarkable
### Smallest valuable version
### Outcomes
### Not doing
### Directions considered
- <variant>: why it was not chosen
### Risks
### Settled vs. open for P1
**Settled:** <topics P1 need not re-ask>
**Open:** <topics P1 must cover>
```

- **Park** writes it with `**Status:** Draft`.
- **Hand-off** writes it with `**Status:** Approved`.

**Slug:** kebab-case, at most five words, proposed in Converge and confirmed
together with the concept. It is refused when branch `prd/<slug>` already
exists (`git show-ref --verify refs/heads/prd/<slug>`), and the skill
proposes another.

## The hand-off

1. Write the concept file with `**Status:** Approved`.
2. Call `start_work` with `branch: "prd/<slug>"` and
   `prompt: "/prd <slug>, continuing a hand-off."`, the kickoff fixed by the
   bmad spec. Use the MCP tool, or `maestro start` when it is unavailable.
3. Report as the `start` skill does: `"started"` means the PRD session is
   running; a `command` is given to the user to run. Then stop.

## Needed on feat/bmad-feature-workflow

One entry step in `plugin/skills/prd/stages/p1-discover.md`:

> If `<main>/.maestro/runs/ideas/*-<slug>.md` exists, copy its
> `## Concept (from maestro:idea)` section into the notes file, tell the user
> it came from maestro:idea, and interview only for the items under "Open"
> and any P1 checklist items it does not cover.

Until that lands, P1 runs a full interview and ignores the concept; nothing
breaks. This is proposed to that branch's controller; this branch does not
edit it.

## Other changes

- `plugin/skills/start/SKILL.md`: one closing line sending a raw idea that
  needs shaping to `maestro:idea`.
- `plugin/.claude-plugin/plugin.json`: version 0.1.0 to 0.2.0. Other branches
  may conflict on this line at merge time; take the higher version.
- Project docs that list the plugin skills gain `idea`, with the note that
  installed skills are a snapshot refreshed by `claude plugin update
  maestro@maestro`.

## Testing

`test/skills/idea.test.ts` reads the skill file and asserts:
- frontmatter with `name: idea` and a nonempty `description`;
- the exact kickoff `/prd <slug>, continuing a hand-off.` and `start_work`;
- the path `.maestro/runs/ideas/`;
- every concept heading listed above;
- AskUserQuestion;
- and that `.gitignore` covers `.maestro/runs/`.

When the bmad branch's `test/skills.test.ts` lands, this test can fold into
it.

## Risks

- **The P1 step never lands.** The concept is then lost to P1. Mitigation:
  the skill tells the user the concept path in its hand-off report, so they
  can point the analyst at it.
- **Parked concepts accumulate** in `.maestro/runs/ideas/`. They are small
  and gitignored, and the user can delete them.
- **The bmad kickoff text changes** before it merges. The test pins the
  string; after merging main in, update both together.
