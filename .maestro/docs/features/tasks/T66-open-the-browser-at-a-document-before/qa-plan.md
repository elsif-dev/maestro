# QA Plan: Open the browser at a document before asking the user to approve it

**Status:** Approved
**Task:** T66 Open the browser at a document before asking the user to approve it (#66)
**PRD:** none — task runs without a PRD; decisions and acceptance criteria are issue #66@3952bbf643c77f04f78ef90725218cb422bf2d06

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|----|----------|--------|------|--------------|------|
| S1 | Every supported document kind resolves to the correct served URL: PRD, concept/idea, architecture/HLD, ux.md, qa-plan, plan, ux mockup/version, and raw URL; encoded paths and query/hash are preserved safely. | AC1 | automated | n | `test/serve/open-page.test.ts` — document kinds and raw URL resolve to served URLs |
| S2 | `open_page` starts the worktree dev server when stopped and reuses the existing server and assigned port when already running. | AC1 | automated | n | `test/serve/open-page.test.ts` — starts stopped server and reuses live server |
| S3 | When an SSE-connected page exists, it receives navigation to the resolved URL and the system opener is not called. | AC2 | automated | n | `test/serve/open-page.test.ts` — connected tab navigates instead of opening browser |
| S4 | With no connected tab, opener is called; when no display is available or opener rejects, result is `opened:false` with reason and URL and no throw. | AC3 | automated | n | `test/serve/open-page.test.ts` — opener success, no display, and opener failure |
| S5 | Auto-open defaults on; when config disables it, neither opener nor tab navigation occurs and the URL is still returned. | AC4 | automated | n | `test/config/schema.test.ts` — open-page switch defaults on and accepts off; `test/serve/open-page.test.ts` — off returns URL without side effects |
| S6 | MCP `open_page` and CLI `maestro open` resolve and return the same URL/result fields for equivalent inputs, including an explicit raw URL. | AC1 | automated | n | `test/mcp/tools.test.ts` — open_page contract; `test/cli/cli.test.ts` — maestro open parity |
| S7 | Every skill approval gate that uses AskUserQuestion to approve a proposal first invokes `open_page` and prints its URL immediately before the prompt: idea concept, PRD P4/P5, feature-start design/ux/HLD/QA-plan/plan/F7, ux-review, signoff, and other approval gates. | AC5 | automated | n | `test/skills/open-page-approval.test.ts` — static scan of skill approval prompts and open_page ordering |
| S8 | A real-browser smoke confirms a document URL opens in a new browser page when no tab is connected, and navigates the already-connected Maestro tab on a second request. | AC1 | manual | y | Follow S8 sign-off steps; verify visible URL and document content in both cases |
| S9 | Path traversal and invalid doc references are rejected without serving files outside the docs root; tests use only fake openers and never launch a browser. | AC1 | automated | n | `test/serve/server.test.ts` — docs traversal rejected; `test/serve/open-page.test.ts` — fake opener only |
| S10 | An app target using a service resolved through `ports`, or an explicit port, starts a proxy when stopped and reuses a healthy proxy; returned URL is the proxy annotator URL, and neither fake opener nor tab navigation ever receives the raw app origin. | AC6 | automated | n | `test/serve/open-page.test.ts` — app target starts/reuses proxy and only opens proxy URL |
| S11 | When a proxy page is already connected, app-target open navigates it to the proxy URL and waits for/returns the navigation acknowledgement with `via: tab`; raw app origin is never sent. | AC6 | automated | n | `test/serve/open-page.test.ts` — connected proxy tab acknowledges app navigation |
| S12 | With no display or a failing opener and no connected proxy tab, app-target open returns the proxy URL with `opened:false` and a reason without throwing. | AC6 | automated | n | `test/serve/open-page.test.ts` — app proxy URL survives unavailable and failing opener |
| S13 | An unknown service name or a service with no assigned port is rejected with `UsageError` before proxy startup or opening. | AC6 | automated | n | `test/serve/open-page.test.ts` — unknown and unassigned app services return usage errors |
| S14 | MCP `open_page` and CLI `maestro open` accept equivalent app targets and return the same proxy URL/result fields; neither path opens or navigates to the raw app origin. | AC6 | automated | n | `test/mcp/tools.test.ts` — app target contract; `test/cli/cli.test.ts` — app-target CLI parity |
| S15 | F7 verify/sign-off, `maestro:signoff` app-demo scenarios, and ux-review live-app approval gates call `open_page` with an app target, then read pending annotations using `ux_annotations` and address them before the approval `AskUserQuestion`. | AC7 | automated | n | `test/skills/open-page-approval.test.ts` — app demo gates open proxy and read/address annotations before approval |

## Risk areas

- **Environment reads:** only `src/config/` and `src/runner/` may read `process.env`; the opener and serve/MCP/CLI paths must receive dependencies/configuration rather than reading environment directly.
- **Browser isolation in tests:** unit/integration tests must inject a fake opener and use an ephemeral local docs server or stubs. No test may invoke `xdg-open`, `open`, or a real browser.
- **Path traversal:** doc path resolution must normalize and validate paths beneath the served docs root, reject traversal and unsafe dotfiles, and avoid treating arbitrary local paths as URLs. Raw URLs should be validated separately.
- **Headless merge overlap:** `feat/headless-merge-queue` is changing `src/mcp/tools.ts` tool registration and CLI help. Merge/rebase verification must ensure `open_page` remains registered and `maestro open` help/dispatch remains intact with queue changes.
- **SSE lifecycle and failures:** stale connections must not suppress the system opener indefinitely; opener failure and absent display must remain nonfatal while preserving a printable URL.
- **Approval ordering:** static skill checks should detect every AskUserQuestion approval prompt, including newly added gates, and require the tool call plus printed URL directly before the prompt.
- **Proxy origin confinement:** proxy arbitrary app ports only through a loopback target on `127.0.0.1`; reject non-loopback origins and ensure opener/navigation receive the proxy annotator URL, never the app's raw port.
- **Proxy lifecycle and annotation acknowledgement:** validate service/port resolution before launching a proxy, reuse only a healthy proxy for the correct worktree and target, preserve tab navigation acknowledgements, and keep proxy URL fallback behavior nonfatal when display/opening fails.
- **Annotation gate coverage:** approval gates for live app demos must fetch pending `ux_annotations` and address them before accepting approval; a static skill check should identify omitted or reordered calls.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S8 | `<url printed by maestro open>` | With the Maestro dev server stopped, run `maestro open docs/setup.md`; confirm a browser opens at the rendered document and the returned URL matches. Then keep that page connected, request a second document, and confirm the same tab navigates and the CLI reports `via: tab`. | none | `docs/setup.md` in this worktree |

### Seed data and fixtures

No external seed data. Use an existing served document in this worktree for the browser smoke; automated cases create temporary docs and fake SSE clients/opener. Avoid writing fixtures outside test temp directories.

### Accounts

No external login; Login is `none`.

### Flags and config

Auto-open is on by default. For the S8 smoke, use the normal default config and ensure no headless/no-display override applies. The URL is printed by `maestro open`.

### Services

The local docs server chooses its own free port when `maestro` is not configured as a service. `maestro serve` and `maestro open` start or reuse it and print the URL; use the URL printed by `maestro open` for S8. The current `.maestro/config.yml` defines no app services, so an app-demo readiness row cannot run against a configured service in this repository; app proxy behavior is covered with automated service/port fixtures until an app service is available. No `maestro ports` allocation or `.env.worktree` value is needed for S8.

### Stubs and reset

Automated tests inject a fake opener and fake SSE client, and bind any real local server to an ephemeral port. No browser process is launched by tests. Stop the local serve process after S8 and remove only temporary fixture docs created for the smoke.

### Setup command

`maestro serve` (starts or reuses the worktree's docs server and prints its URL; safe to rerun).

