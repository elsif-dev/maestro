---
name: idea
description: Use when someone has a raw product or feature idea to explore creatively and shape into a concept before writing a PRD.
---

# Shaping an idea

Use this skill for `/maestro:idea [raw idea | path to a parked concept]`. Work in the current Claude session, from any checkout. Shape a product concept through conversation; leave technical design and implementation for later work.

Send every question through AskUserQuestion, one question per message. Offer concrete options with the recommended option first. Propose ideas before asking, build on the user's choices, and keep the discussion about the product.

## The conversation

Move through these phases. Let the user revise an earlier answer when a later phase reveals a better direction.

1. **Spark:** Restate the raw idea in one line. Ask what excites the user about it.
2. **Ground:** Ask one to three questions about the problem and who has it. Write back your understanding, separating what the user said from your assumptions, and invite correction.
3. **Diverge:** Offer three to five variants, each labeled wild, bold, or practical and named for its lens. Use lenses such as an analogy from another domain, a flipped constraint, 10x or 1/10th scope, a different audience, or removing the obvious core. Ask the user to pick, combine, or request another round.
4. **Remarkable:** Offer two or three ways the idea might become something a user would tell a friend about. Ask which matters most.
5. **Converge:** Identify the top three risks, the smallest valuable version, explicit non-goals (YAGNI), and a proposed slug.
6. **Concept:** Propose a kebab-case slug of at most five words (from Converge) and confirm it with the concept.
   Before writing or updating any concept file, run `git show-ref --verify refs/heads/prd/<slug>` from the current checkout; if that branch exists, refuse this slug, propose another, confirm it, and repeat this check before writing anything. For a parked file, apply the check before changing its status or content.
   Find the main checkout with `git rev-parse --path-format=absolute --git-common-dir` (use the parent of the returned common Git directory as `<main>`, even from a linked worktree), and write the concept as `**Status:** Draft` at `<main>/.maestro/runs/ideas/<yyyy-mm-dd>-<slug>.md`, using today's date, in the template below — for a resumed parked file, update that same file in place; do not create a second concept file. `.maestro/runs/` is gitignored.
   Call `open_page` with `path:` that concept file path (or `maestro open <path>` if MCP is unavailable) and print the returned URL in the message.
   Show the full concept, then ask AskUserQuestion for explicit approval, edits, or a return to Diverge.
   If the user rejects it, revise or return to Diverge, update the same file, and repeat the open_page call and approval question for the revised concept. Never hand off without that approval.

If the argument is a path to a parked concept, read that file, summarize it, and ask whether to hand off now, keep exploring from Diverge, or revise it. Keep its path for every later update. A request to hand off still requires explicit approval of the concept shown in this session.

When the idea is design-led work on an existing UI, offer `/maestro:ux-review <slug>` as an alternative to starting the PRD directly, so the user can watch and revise mockups before the interview.

After approval, ask whether to start the PRD now, park the concept, or keep exploring. If the user keeps exploring, return to the relevant phase and seek approval again. Parking leaves the concept Draft and stops; hand-off writes it as Approved.

## The concept file

Use this template, filling every section with the user's choices and marking unresolved matters under Open:

```markdown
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

## The hand-off

Only after explicit concept approval and the user's choice to start the PRD, write or update the concept with `**Status:** Approved`. Call `start_work` with `branch: "prd/<slug>"` and `prompt: "/prd <slug>, continuing a hand-off."`. Use the MCP tool, or run `maestro start prd/<slug> --prompt "/prd <slug>, continuing a hand-off."` if it is unavailable.

Always report the concept path. If the result's `controller` is `"started"`, tell the user that the PRD session is running in its workspace. If the result has a `command`, give the user that command to run and the concept path. Then stop. When parking, report the Draft concept path and stop.
