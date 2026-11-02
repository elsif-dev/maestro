# QA Plan: UX review annotator — annotation list with page markers
**Status:** Approved
**Task:** T111 UX review annotator — annotation list with markers (#111)
**PRD:** .maestro/docs/ux/annotator-list-markers/ux.md@47c4022

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | The session list shows every annotation's text, location (selector/region summary), state badge and done flag, grouped by URL with the current page first | AC1 | automated | n | `test/serve/live-overlay.test.ts` — grouping/rendering helper builds current-page group first, other-URL groups after, and includes text/location/state/done per row |
| S2 | List rows reflect live state changes: an SSE `addressed` event updates the badge, reply, "Addressed by agent" label and done flag without a full reload | AC1 | automated | n | `test/serve/proxy-routes.test.ts` — SSE state-change event delivers updated state/reply/done over `/__maestro/events`; `test/serve/live-overlay.test.ts` — `updateFromEvent`/render helper applies an incoming state event to the matching row |
| S3 | Open entries sort ahead of done entries within each URL group; **Hide done** removes done rows from both current and other-page groups without changing stored state | AC1 | automated | n | `test/serve/live-overlay.test.ts` — pure grouping/sort helper: open-before-done ordering, hide-done filter is display-only |
| S4 | A manual toggle (check/uncheck) flips the done flag via the new HTTP route, independent of queued/delivered/addressed transport state; agent-addressed rows keep their reply and addressed state when manually reopened | AC1 | automated | n | `test/store/*.test.ts` or `test/ux/annotations.test.ts` — store/`annotations.ts` manual-done and reopen case preserves `reply`/`addressed_at`; `test/serve/proxy-routes.test.ts` — new done route flips `done` and rejects cross-origin/cross-checkout requests |
| S5 | Agent addressing (`ux_address`) sets done automatically and labels the row "Addressed by agent"; manual completion labels the row "Done by you" and never fabricates a reply | AC1 | automated | n | `test/ux/annotations.test.ts` — `address()` sets done+reply; manual-done path sets done with no reply; `test/serve/live-overlay.test.ts` — label helper picks "Addressed by agent" vs "Done by you" from (reply present, done-source) |
| S6 | Every annotation whose anchor is on the current page gets a numbered pin there; pins are omitted for other-page annotations | AC2 | automated | n | `test/serve/live-overlay.test.ts` — pin-placement helper filters to current-URL annotations only and numbers each pin with the annotation's session `seq` |
| S7 | Pin numbering matches the corresponding list entry's number and is the annotation's stable session `seq`, so re-sorting (open/done reorder) or an SSE state update never renumbers a pin or row; clicking/activating a pin focuses and scrolls its list row into view, and vice versa | AC2 | automated | n | `test/serve/live-overlay.test.ts` — numbering helper derives the displayed number from `seq` (not array/list position) and keeps it stable across a re-sort and across `updateFromEvent`; focus-wiring helper maps pin id ↔ row id both directions |
| S8 | Done pins render visually distinct (dimmed, with a check) from open pins; element-target pins place at the element's top-left, region-target pins at the region box's top-left | AC2 | automated | n | `test/serve/live-overlay.test.ts` — marker-placement helper: done styling flag set from row `done`, coordinate chosen from `box.x`/`box.y` for both element and region targets |
| S9 | A lost anchor (selector no longer resolves) renders a hollow/dashed pin at the stored coordinates with a "moved?" hint, and its list entry says "Anchor not found" with the saved location — never presented as a successful match | AC2 | automated | n | `test/serve/live-overlay.test.ts` — lost-anchor fallback helper returns hollow/dashed style + stored box coords when `querySelector` resolution fails, and a distinct "not found" label |
| S10 | The list and marker rendering (grouping, sorting, numbering, done/lost styling) and the manual-done/reopen/addressed state transitions are covered by automated tests, including the new HTTP route's origin check | AC3 | automated | n | `test/serve/live-overlay.test.ts`, `test/serve/proxy-routes.test.ts`, `test/ux/annotations.test.ts` — full set above; `npm run test:quiet` for the suite totals |
| S11 | Opening the panel on a page with annotations shows current-page rows first, numbered pins on the page at the right spots, and a done row rendered dimmed/checked | F111 | manual | y | Live proxied page — follow Sign-off readiness steps |
| S12 | Checking a row's done box dims its pin and labels the row "Done by you"; unchecking it reopens the row and restores the open pin style | F111 | manual | y | Live proxied page — follow Sign-off readiness steps |
| S13 | Clicking a page pin focuses and scrolls the matching list row into view; focusing a row highlights its pin | F111 | manual | y | Live proxied page — follow Sign-off readiness steps |
| S14 | An annotation whose selector no longer resolves shows a hollow/dashed "moved?" pin at its saved position and "Anchor not found" in its row | F111 | manual | y | Live proxied page — follow Sign-off readiness steps |
| S15 | **Hide done** and **Other pages** toggles filter the list visually without changing any annotation's stored state | F111 | manual | y | Live proxied page — follow Sign-off readiness steps |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S11 | `http://127.0.0.1:${MAESTRO_PROXY_PORT}/ux/annotator-list-markers/list-markers.html` | Run the setup command, then open this URL. Click **Panel** in the bottom-right toolbar. Confirm the current-page group lists the seed annotations with text, location, state badge and done flag, and that each current-page annotation has a matching numbered pin on the page. Confirm the seeded done annotation's row is dimmed/checked and its pin is dimmed. | none | Seed: `S1-open`, `S2-done-manual`, `S3-addressed` (see Seed data and fixtures) |
| S12 | `http://127.0.0.1:${MAESTRO_PROXY_PORT}/ux/annotator-list-markers/list-markers.html` | With the panel open, check the box on the open seed row (`S1-open`). Confirm the row switches to "Done by you" and its pin dims. Uncheck it; confirm the row reopens, the "Done by you" label disappears, and the pin returns to its open style. | none | Seed: `S1-open` |
| S13 | `http://127.0.0.1:${MAESTRO_PROXY_PORT}/ux/annotator-list-markers/list-markers.html` | With the panel open, click the numbered pin matching `S1-open`. Confirm its list row scrolls into view and is outlined. Then click elsewhere on that row; confirm its pin is visibly emphasized. | none | Seed: `S1-open` |
| S14 | `http://127.0.0.1:${MAESTRO_PROXY_PORT}/ux/annotator-list-markers/list-markers.html` | Confirm the seeded lost-anchor annotation (`S4-lost-anchor`, selector that does not exist on the page) shows a hollow dashed pin with a "moved?" hint at its saved coordinates, and its row reads "Anchor not found" with the saved location. | none | Seed: `S4-lost-anchor` |
| S15 | `http://127.0.0.1:${MAESTRO_PROXY_PORT}/ux/annotator-list-markers/list-markers.html` | Toggle **Hide done** on; confirm `S2-done-manual`/`S3-addressed` rows disappear from the list while their pins and stored state are unchanged (toggle off and re-open the panel to confirm state persisted). Toggle **Other pages** off; confirm the other-URL group (`S5-other-page`) disappears from the list without affecting current-page rows. | none | Seed: `S2-done-manual`, `S3-addressed`, `S5-other-page` |

### Seed data and fixtures

`scripts/seed-t111.ts` clears and re-inserts five fixed annotation rows for the `annotator-list-markers` slug in this checkout's store, targeting the fixture page served at `/ux/annotator-list-markers/list-markers.html`:
- `S1-open` — element target on the fixture page, state `delivered`, no reply, done `false`.
- `S2-done-manual` — element target on the fixture page, state `delivered`, done `true` via manual toggle (no reply).
- `S3-addressed` — region target on the fixture page, state `addressed` with a reply, done `true` via `ux_address`.
- `S4-lost-anchor` — element target on the fixture page with a selector that matches nothing on it (e.g. `#does-not-exist`), state `delivered`, done `false`.
- `S5-other-page` — element target on a different URL path than the fixture page, any state, used to populate the "other pages" group.

The setup command runs this script before starting the proxy, so every sign-off pass starts from these five rows.

### Accounts

None. The proxy and panel require no login.

### Flags and config

No feature flags. The manual-done route is new in this task; no config toggle gates it.

### Services

Run `maestro ports` in this worktree to assign `maestro` (fixture target) and `maestro-proxy` ports, exposed as `MAESTRO_PORT` and `MAESTRO_PROXY_PORT` in `.env.worktree`. The proxy serves the overlay at `http://127.0.0.1:${MAESTRO_PROXY_PORT}/`, forwarding to the fixture target on `http://127.0.0.1:${MAESTRO_PORT}/`.

### Stubs and reset

No network stubs. The live proxy and target server are real local processes (`maestro serve`, `maestro serve --proxy`); the SSE/poll loop and manual-done route run against the real `maestro.db`. To reset between passes, rerun the setup command — `scripts/seed-t111.ts` is idempotent and clears/re-inserts the five seed rows each time. Stop the proxy (`maestro serve --proxy --stop` or by stopping the worktree's serve) after sign-off.

### Setup command

`node scripts/seed-t111.ts && maestro serve --proxy http://127.0.0.1:${MAESTRO_PORT}/ --slug annotator-list-markers`

Run from this worktree after `maestro ports` has assigned `MAESTRO_PORT`/`MAESTRO_PROXY_PORT` in `.env.worktree`. This seeds the five fixed annotation rows (idempotent — safe to rerun for a reset) and then starts (or reuses) the annotating proxy on `MAESTRO_PROXY_PORT` against the fixture target on `MAESTRO_PORT` for the `annotator-list-markers` slug.

## Risk areas

- The manual-done flag and its HTTP route, the URL-grouping/sort, pin numbering, and lost-anchor fallback are all new surfaces (no `done` column or route exists yet); a migration is needed and must be append-only per `src/store/migrations.ts`.
- Reopening a manually-done row must not touch the agent's recorded `reply`/`addressed_at`; only the reviewer's done flag changes — a likely place for state bleed-through.
- Pin/row numbers must come from the annotation's stable session `seq`, not its position in the sorted/filtered list — deriving the number from array index instead would renumber pins on every re-sort (open/done reordering) or SSE state update.
- Lost-anchor detection runs client-side (`querySelector` failing at render time) — a selector that intermittently matches (e.g. due to late-rendering content) could flicker between "found" and "Anchor not found".
- The new done-toggle route needs the same origin check as `/__maestro/annotations` and `/__maestro/navigate`; missing it would be a CSRF-style gap.
- Other-pages and hide-done filters must stay purely presentational; a bug that persists filter state as annotation state would violate AC1's live-update requirement.
