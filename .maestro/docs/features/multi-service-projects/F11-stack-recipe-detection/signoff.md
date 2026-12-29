# Sign-off: F11 Stack recipe detection
**Feature:** F11 Stack recipe detection (#497)
**Readiness:** Verified
**Readiness note:** S14: configure skill step 5 table covers proposal display, provenance, field-level retry preserving other edits (per-field validation messages match recipe.test.ts S6). S15: step 5 "Start without health" row shows exact warning text and skip explains service stays included as plain path. S16: step 5 "Already confirmed" row offers Keep (recommended) and step 7 commit summary distinguishes recipe-bearing vs recipe-free services. Seeded workspace at .maestro/runs/f11-recipe-signoff/acme-workspace has no workspace.yml yet; `workspace detect` run there prints the expected api/web/worker proposals with provenance and the worker Procfile note. start.sh sets PATH to a wrapper invoking this branch's src/cli/bin.ts and an unreachable MAESTRO_MCP_URL so the configure skill's documented CLI fallback is reached.; probe: S14 terminal: `/maestro:configure not probed; S15 terminal: `/maestro:configure not probed; S16 terminal: `/maestro:configure not probed

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | Detection reads compose, Makefile, Procfile, package.json scripts and `.maestro/config.yml` ports from a service fixture and records source/field provenance; an absent source contributes nothing. | automated | n | Pass |  |  |
| S2 | Field merge follows compose → Makefile → Procfile → package scripts → config ports precedence independently for start/stop/health; ports union, deduplicate and sort across sources. | automated | n | Pass |  |  |
| S3 | When both compose filenames exist, `docker-compose.yml` is selected; for a compose file with multiple services, width counts all declared services and health comes from the first declared service with a healthcheck. | automated | n | Pass |  |  |
| S4 | Width sums all detected source widths (compose service count, one per Makefile/Procfile/package source) with minimum one, and RSS is width × 512 MiB, including a lower-precedence source whose commands lose. | automated | n | Pass |  |  |
| S5 | A service with no recipe-bearing source has no proposed recipe; a ports-only config source still yields an incomplete proposal without start. | automated | n | Pass |  |  |
| S6 | Edited ports outside 1–65535 and non-positive, non-integer width/RSS values return field-specific validation errors; a retry preserves other edited fields. | automated | n | Pass |  |  |
| S7 | Confirming a recipe writes a workspace service object `{ path, recipe }` with start, stop, health, ports, width and `rss_bytes`; the resulting workspace config parses. | automated | n | Pass |  |  |
| S8 | Skipping a proposal writes that service as a plain string path; skipping a previously confirmed recipe clears it back to a plain path on commit. | automated | n | Pass |  |  |
| S9 | Re-detect carries an existing confirmed recipe unchanged; choosing keep preserves its serialized bytes even when a fresh proposal differs. | automated | n | Pass |  |  |
| S10 | Existing string-only `workspace.yml` service entries continue to parse and resolve through `servicePathOf` with no recipe. | automated | n | Pass |  |  |
| S11 | `stackRunning` returns running only when a configured health command's fake exec succeeds; fake failure is not running, and missing health returns unknown without invoking exec. | automated | n | Pass |  |  |
| S12 | A compose/Procfile fixture detects the same proposal on repeated runs without invoking Docker, make, npm scripts, Procfile commands or starting a process/container. | automated | n | Pass |  |  |
| S13 | `maestro workspace detect` plain and JSON output reports proposed recipe fields, provenance, notes and carried-over status without prompting. | automated | n | Pass |  |  |
| S14 | The configure flow displays the proposal and provenance, then lets the owner confirm or edit it; invalid input identifies the field and retries only that field while retaining other edits. | manual | y | Unverified | Works |  |
| S15 | The configure flow warns that a recipe without health cannot be reported running, allows continuing/editing, and states that skipping leaves the service included with a plain path entry. | manual | y | Unverified | Works |  |
| S16 | Re-running configure shows an already-confirmed recipe and keeping it preserves it; the success summary distinguishes written recipes from services without recipes. | manual | y | Unverified | Works |  |
