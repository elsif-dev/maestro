# QA Plan: Stack recipe detection
**Status:** Approved
**Feature:** F11 Stack recipe detection (#497)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@10796ba

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Detection reads compose, Makefile, Procfile, package.json scripts and `.maestro/config.yml` ports from a service fixture and records source/field provenance; an absent source contributes nothing. | AC1 | automated | n | `test/multirepo/recipe.test.ts` — parses each recipe source and provenance |
| S2 | Field merge follows compose → Makefile → Procfile → package scripts → config ports precedence independently for start/stop/health; ports union, deduplicate and sort across sources. | AC1 | automated | n | `test/multirepo/recipe.test.ts` — field precedence and port union |
| S3 | When both compose filenames exist, `docker-compose.yml` is selected; for a compose file with multiple services, width counts all declared services and health comes from the first declared service with a healthcheck. | AC1 | automated | n | `test/multirepo/recipe.test.ts` — compose filename tie-break, width and healthcheck order |
| S4 | Width sums all detected source widths (compose service count, one per Makefile/Procfile/package source) with minimum one, and RSS is width × 512 MiB, including a lower-precedence source whose commands lose. | AC1 | automated | n | `test/multirepo/recipe.test.ts` — width/RSS heuristic |
| S5 | A service with no recipe-bearing source has no proposed recipe; a ports-only config source still yields an incomplete proposal without start. | AC1 | automated | n | `test/multirepo/recipe.test.ts` — no proposal and ports-only proposal |
| S6 | Edited ports outside 1–65535 and non-positive, non-integer width/RSS values return field-specific validation errors; a retry preserves other edited fields. | AC1 | automated | n | `test/multirepo/recipe.test.ts` — ports and positive integer input validation |
| S7 | Confirming a recipe writes a workspace service object `{ path, recipe }` with start, stop, health, ports, width and `rss_bytes`; the resulting workspace config parses. | AC2 | automated | n | `test/multirepo/commit.test.ts` — confirmed recipe persisted and schema-valid |
| S8 | Skipping a proposal writes that service as a plain string path; skipping a previously confirmed recipe clears it back to a plain path on commit. | AC2 | automated | n | `test/multirepo/commit.test.ts` — skipped and cleared recipe are plain entries |
| S9 | Re-detect carries an existing confirmed recipe unchanged; choosing keep preserves its serialized bytes even when a fresh proposal differs. | AC2 | automated | n | `test/multirepo/detect.test.ts` — confirmed recipe carried over unchanged |
| S10 | Existing string-only `workspace.yml` service entries continue to parse and resolve through `servicePathOf` with no recipe. | AC2 | automated | n | `test/multirepo/schema.test.ts` — legacy string service entry compatibility |
| S11 | `stackRunning` returns running only when a configured health command's fake exec succeeds; fake failure is not running, and missing health returns unknown without invoking exec. | AC3 | automated | n | `test/multirepo/health.test.ts` — health-only gate, failure and absent health |
| S12 | A compose/Procfile fixture detects the same proposal on repeated runs without invoking Docker, make, npm scripts, Procfile commands or starting a process/container. | AC4 | automated | n | `test/multirepo/recipe.test.ts` — deterministic filesystem-only detection |
| S13 | `maestro workspace detect` plain and JSON output reports proposed recipe fields, provenance, notes and carried-over status without prompting. | F11 | automated | n | `test/cli/workspace.test.ts` — detect recipe report in plain and JSON modes |
| S14 | The configure flow displays the proposal and provenance, then lets the owner confirm or edit it; invalid input identifies the field and retries only that field while retaining other edits. | F11 | manual | y | — |
| S15 | The configure flow warns that a recipe without health cannot be reported running, allows continuing/editing, and states that skipping leaves the service included with a plain path entry. | F11 | manual | y | — |
| S16 | Re-running configure shows an already-confirmed recipe and keeping it preserves it; the success summary distinguishes written recipes from services without recipes. | F11 | manual | y | — |

## Risk areas

- Static source conventions can produce incomplete or misleading commands for unusual services. Tests prove the approved precedence and parsing rules; the confirm/edit/skip step remains necessary for real projects.
- The width/RSS heuristic is an estimate. Summing all detected sources can overestimate stacks with redundant files, while 512 MiB per width is not measured from runtime behavior.
- Compose health selection is deliberately first declared service with a supported `CMD`/`CMD-SHELL` test. Unsupported healthcheck forms remain absent, so the user must review the proposal.
- Skill-level retry, missing-health warnings and clear-on-skip behavior cross the terminal interaction and commit boundary; automated core tests alone cannot establish that the prompts communicate the consequences clearly.
- F11 must not execute recipe commands. All test coverage uses fixture files and fake `exec`; no real container or service process is part of this plan.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S14 | terminal: `/maestro:configure` | Run configure at the seeded workspace root. Review `api`'s compose and config port union, health and sizing, `web`'s field provenance, and `worker`'s Makefile-over-Procfile proposal; edit a port to `70000`, verify the field-specific retry, then enter a valid port and confirm. Check that no recipe command runs. | none | `f11-recipe-workspace` fixture; `api`, `web`, `worker` |
| S15 | terminal: `/maestro:configure` | Reset with the setup command. Review the service proposal with no health command and confirm the warning says F12 cannot report it running. Skip `web`'s recipe and finish; verify `web` remains included as a plain path entry in workspace.yml. | none | `f11-recipe-workspace` fixture; `web` |
| S16 | terminal: `/maestro:configure` | Reset and confirm `api`'s recipe. Change a recipe source file, run configure again, choose keep for the already-confirmed recipe, and verify its workspace.yml recipe bytes are unchanged. Check the final summary names recipe-bearing and recipe-free services. | none | `f11-recipe-workspace` fixture; confirmed `api` recipe |

### Seed data and fixtures

The setup command copies `makeWorkspaceFixture()` from `test/helpers/workspace-fixture.ts` to `.maestro/runs/f11-recipe-signoff`, then adds sign-off-only data: a second declared compose service with a healthcheck in `api/docker-compose.yml`, a `stop` script in `api/package.json`, a `services:` port entry in `api/.maestro/config.yml`, and `worker/Makefile` with `start`, `stop` and `health` targets. The existing worker Procfile exercises precedence; `shared` remains without recipe sources. Run the command before each sign-off pass to reset the workspace.

### Accounts

None.

### Flags and config

None.

### Services

None are started. Detection reads fixture files only; stack health scenarios use a fake `exec`. No ports are allocated.

### Stubs and reset

No stubs for the terminal flow. Automated `stackRunning` coverage supplies fake `exec` outcomes. Reset by rerunning the setup command, which removes and rebuilds the sign-off workspace.

### Setup command

```sh
node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
import { makeWorkspaceFixture } from "./test/helpers/workspace-fixture.ts";
const dest = path.resolve(".maestro/runs/f11-recipe-signoff");
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });
const fixture = makeWorkspaceFixture();
fs.cpSync(fixture.root, dest, { recursive: true });
const workspace = path.join(dest, "acme-workspace");
const api = path.join(workspace, "services/api");
const composePath = path.join(api, "docker-compose.yml");
let compose = fs.readFileSync(composePath, "utf8");
compose += "\n  sidecar:\n    image: busybox\n    ports:\n      - \"4100:4100\"\n    healthcheck:\n      test: [\"CMD-SHELL\", \"true\"]\n";
fs.writeFileSync(composePath, compose);
const packagePath = path.join(api, "package.json");
const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
pkg.scripts.stop = "node scripts/stop.js";
fs.writeFileSync(packagePath, JSON.stringify(pkg, null, 2) + "\n");
const configPath = path.join(api, ".maestro/config.yml");
fs.appendFileSync(configPath, "\nservices:\n  fixture-extra: 4200\n");
fs.writeFileSync(path.join(workspace, "services/worker/Makefile"), "start:\n\t@true\nstop:\n\t@true\nhealth:\n\t@true\n");
console.log(workspace);
'
```
