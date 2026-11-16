# ux-review on the rendered page
**Status:** Approved
**Feature:** F11 ux-review on the rendered page (#272)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2
**User-visible:** yes — the reviewer approves the rendered UX page in the pane, and `ux check` exposes whether later mockup or frame edits un-settle that approval.

The approved [UX document](ux.md) and its `mockups/` frames define the review flows and states. Its command transcripts, paths, and commit IDs are illustrative where they differ from the exact interfaces below. For sign-off, create a throwaway git worktree or temporary git repository with a configured docs server and a review slug such as `checkout-review`. Seed `ux.md` with the required sections and references to `mockups/checkout.html`, `mockups/output.txt`, and `mockups/errors/failure.ansi`; include a nested HTML state and an asset such as `mockups/style.css`. The text and ANSI frames show a command, normal output, and an error state. Open `/ux/checkout-review/` through `open_page` and inspect all listed UI and terminal states, including the nested state. The page must list exactly the four renderable files and omit the CSS asset. Approve in the pane, call `ux_settle`, and show the resulting `ux_check` state. Then, in separate resettable copies, add a nested renderable, change frame bytes, and remove an HTML file; each check must name its path and report `changed`. Also seed an older Approved `ux.md` with no `settled.json` to show `unhashed`, a Draft review with a stale record to show that draft validation ignores it, and unsafe or missing `mockups/` trees to show fail-closed checks. Reset by removing the throwaway checkout and stopping the docs server. No login, account, feature flag, database, external service, or model stub is needed. The existing static `maestro serve` and F9 ANSI renderer suffice.

## Decisions

### Commit one settlement manifest with the approval

`src/ux/settle.ts` keeps its existing `check(root, slug, { settling: true })` gate and Approved status rewrite. After that gate, call F10's `hashRenderables(paths.mockups)` and write `.maestro/docs/ux/<slug>/settled.json` as `{ "digest": "<sha256>", "files": [{ "path": "nested/file.html", "sha256": "<sha256>" }] }`. Paths are sorted POSIX relative paths *inside* `mockups/`, without a `mockups/` prefix; the helper includes nested `.html`, `.htm`, `.txt`, and `.ansi` files, regardless of whether `ux.md` names them. Hash exact file bytes. Use the digest returned by F10's helper rather than defining a second digest algorithm. Write deterministic JSON with a final newline and replace any prior record on re-settlement. Stage `ux.md`, `mockups/` (including deletions), and `settled.json`, then include all three paths in the existing `git commit --only -m "ux: approve <slug>" -- ...`. The commit is the durable record across a controller restart. `versions/`, `reference/`, CSS, images, and other assets are outside the manifest.

Apply `assertSafeUxDir` before reading or writing the record, and reject a symlink at `settled.json` itself before reading, replacing, or staging it. F10's hash walker fails closed on symlinked roots, directories, and files under `mockups/`; F11 relies on that boundary and does not follow them. A missing `mockups/` is an error, and an empty renderable set fails validation even if the index text appears valid. Compute the hash before changing status or the manifest, and rehash after the approval commit; if bytes changed across that boundary, refuse success and require another review. No store migration or configuration key is needed.

Verified in this worktree: current `settle` rewrites status and commits only `ux.md` and `mockups/`; `uxPaths` has no settlement path; there is no file-hash helper. Verified in F10's draft architecture: the shared helper contract and canonical digest rules below. Architectural assumption until F10 code lands: its implementation follows that contract. F11 must consume it rather than duplicate it.

Rejected: a store table. The approved approach requires the manifest in the approval commit, which keeps the artifact and its attestation in one reviewable revision. Rejected: hashing only paths named in `ux.md`; an added, unlisted renderable must invalidate approval. Rejected: putting snapshots or assets in the manifest; neither is part of the rendered set being approved.

### Expose settlement as a structured check state

Keep `src/ux/check.ts` focused on the structural and index checks F10 is editing. Add `src/ux/settled.ts` as the public library entry point for a normal review check. Its `checkReview(root, slug)` returns:

```ts
type SettlementState = 'draft' | 'settled' | 'changed' | 'unhashed' | 'invalid';
type UxCheckResult = { findings: Finding[]; settled: SettlementState };
```

`findings` retains the existing `{ path, line, message }` shape. `checkReview` first runs `check(root, slug, { settling: false })`. It reads `ux.md` status. For Draft, return `settled: 'draft'` and the structural findings without reading or comparing `settled.json`. An absent or unrecognized status gets a structural finding and cannot pass as a clean Draft. For Approved, a valid manifest matching the live `hashRenderables` output gives `settled: 'settled'`. For every path difference, append a finding with `path: relative(root, settledPath)`, `line: 1`, and the exact text `review changed: added mockups/<path>`, `review changed: changed mockups/<path>`, or `review changed: removed mockups/<path>`, ordered by POSIX path; return `settled: 'changed'`. Thus human output begins `.maestro/docs/ux/<slug>/settled.json:1:`, as existing `check` findings begin at the path relative to `root`. A missing manifest gives `settled: 'unhashed'` and one finding saying `approved review is unhashed: settled.json missing`. This is a legacy state, not a claimed file change. An unreadable, symlinked, malformed, duplicate-path, unsorted, or internally inconsistent record gives `settled: 'invalid'` with a finding on that same repo-relative manifest path; use `invalid settlement record: settled.json` for a malformed record. Structural findings remain in the result even when settlement is valid or changed.

The `digest` and `files` list must both match the live helper output. Compare path lists before hashes to classify added and removed files, then hashes for common paths. A digest mismatch with no per-file difference is an invalid record. A missing `mockups/` tree or hash-walker error, including a symlink or unreadable path, returns `invalid` with a path-specific finding and never becomes ordinary added/removed drift; the check must not throw past CLI or MCP and claim success. A present but empty set also returns `invalid` with a finding. The record is an integrity snapshot, not an authorization signature; someone who deliberately edits both the manifest and files can forge a matching working tree, but the git commit remains the review audit.

`maestro ux check <slug>` prints `No findings.` when clean, otherwise each `<path>:<line>: <message>` finding, then a final `settled: <state>` line. `--json` emits exactly `{ "findings": [...], "settled": "<state>" }` with no human trailing line. Exit 0 only when `findings` is empty and `settled` is `draft` or `settled`; exit 1 for `changed`, `unhashed`, `invalid`, or any finding. The UX mockups' short `settled.json:1:` and `ux.md:14:` prefixes are illustrative; actual `Finding.path` is repo-relative in human and JSON output. `ux_check` returns the same two fields in MCP structured content; its call remains a successful tool invocation that reports validation findings, as it does today. Controllers use the `settled` field, not an empty findings array alone, to decide whether an Approved review may hand off to `/prd`.

Verified: `check` currently returns `Finding[]`; CLI `ux check` exits nonzero when it has findings; MCP `ux_check` currently returns `{ findings }`. Architectural assumption: consumers of the library can move to `checkReview` while `check` remains the structural helper used by `settle` and F10 index validation. Search call sites during build and update consumers that represent the public review result.

Rejected: changing `check` to compare the manifest during `settle`; re-settling after a legitimate revision must be able to pass the structural gate. Rejected: treating a missing legacy record as `changed`, since there is no saved baseline from which to identify a changed path. Rejected: a boolean-only result; it cannot distinguish Draft, drift, and legacy approval for the controller or the user.

### Keep approval on the served review page

Update `plugin/skills/ux-review/SKILL.md` U3 to call `open_page` with `{ ref: slug, kind: 'ux' }`, print the returned `<serve-origin>/ux/<slug>/` URL in the pane, and ask there for explicit approval. On yes, call `ux_settle`, then `ux_check` and proceed to `/prd` only on `settled: 'settled'` with no findings. On “More changes first,” or if a later `ux_check` reports `changed`, return to U2 iteration through `ux-designer`, run the check, obtain approval again, and re-settle. An `unhashed` legacy approval needs the person to review the rendered page and approve a new settlement; an `invalid` record needs repair before the same approval flow. The controller still never edits `ux.md` or `mockups/` directly. The designer supplies HTML mockups for UI, `.txt` or `.ansi` command and error frames for CLI/MCP, and both for a hybrid review. Preserve versions and the live annotator flow.

Verified: `refToUrlPath(root, slug, 'ux')` already resolves the slug to `/ux/<slug>/`, and `test/serve/doc-url.test.ts` asserts it. Confirm the full `open_page` result uses the configured serve origin through `test/serve/open-page.test.ts`; add a focused assertion only if that integration is missing. F9 already renders terminal frames on the UX route.

Rejected: an approval button embedded in mockup HTML. The PRD requires the pane ask. Rejected: treating `ux.md` as the review surface; it remains an index into the rendered page.

### Consume F10's shared renderable contract

F10 (#271) owns `src/ux/renderables.ts` with `listRenderables(mockupsDir): string[]`, `hashRenderables(mockupsDir): { files: { path: string; sha256: string }[]; digest: string }`, and `validateIndexRefs(...)`. Paths are sorted POSIX paths relative to `mockupsDir`; recursion includes only regular files with lowercase `.html`, `.htm`, `.txt`, or `.ansi` suffixes. Hashing fails closed on symlinked roots, directories, or files, while served listings omit unsafe entries and never follow symlinks. Each `files[].sha256` is lowercase hexadecimal SHA-256 of exact file bytes. `digest` is lowercase hexadecimal SHA-256 of a versioned, length-prefixed encoding of each sorted pair of UTF-8 path bytes and raw 32-byte file hash; F10 freezes the exact encoding in a fixture shared with F11. A missing `mockups/` is an error, and an empty renderable set fails validation. `validateIndexRefs` scans each `mockups/...` reference in `## Screens and states`, including unsupported extensions and malformed paths, and returns a per-reference finding with its source line and named path. F10 owns both `src/ux/check.ts` and feature-check integration for these findings, plus `/mockups/<prd>/<feature>/` and `/ux/<slug>/` listing filters. F11 consumes those changes; its build must merge F10's commit before implementing this HLD. F11's new drift code lives in `src/ux/settled.ts`, clear of F10's changes to `check.ts`. F9 (#270) supplies the ANSI panel routes and rendering. This dependency order is a build gate, not a duplicate implementation assignment.

Rejected: adding a second file walker, hash function, index parser, or UX listing filter in F11. Separate implementations would allow the approved set and the served set to disagree.

## Reuse

- `src/ux/paths.ts` for slug validation and safe review-directory resolution; add the record path there or derive it from the guarded directory.
- `src/ux/check.ts` for required sections and F10's reference validation; `settle` keeps its stricter `settling: true` call.
- F10's `listRenderables`, `hashRenderables`, and `validateIndexRefs` as the one definition of the reviewable set. F11 uses the hash result for write and compare, while F10 uses the list for serving.
- `src/ux/settle.ts` and its existing approval commit; extend the path list and returned commit without changing the approval message.
- `src/cli/ux.ts`, `src/mcp/ux-tools.ts`, and existing UX check and settle fixtures. `src/serve/doc-url.ts` and F9's panel renderer need no F11 behavior change.

## Interfaces

`settled.json` is a committed UTF-8 JSON object with exactly `digest` and `files`; every digest and file hash is a lowercase 64-character SHA-256 hex string. `files` is sorted by POSIX relative path and contains no duplicates or `.`/`..` components. Its paths are below `mockups/`, contain only renderable suffixes, and never point through symlinks. `hashRenderables` defines the canonical versioned, length-prefixed digest input. Reading validates this schema before comparing it with live files; a digest mismatch without any path or byte-hash difference is invalid. Re-settling replaces this record in the next `ux: approve <slug>` commit.

The library exposes `checkReview(root, slug): UxCheckResult`; `check(root, slug, { settling })` remains the structural API. CLI human output includes findings and `settled: <state>`; CLI JSON and MCP `ux_check` return `{ findings, settled }`. `ux_settle` still returns `{ commit }`. The HTTP `open_page` contract for `{ ref: slug, kind: 'ux' }` remains `<serve-origin>/ux/<slug>/`; the UX page index links every recursive renderable and no nonrenderable asset, supplied by F10.

Invariants: a settled Approved review has a manifest for the full live renderable set; one added, removed, or byte-changed renderable prevents a settled result. A Draft review's stale manifest has no effect. Every reported drift finding names `mockups/<path>` and its added, changed, or removed operation, while `Finding.path` identifies the repo-relative manifest. A legacy Approved review without a manifest is `unhashed`. Index validation and hash validation use the same suffix set and safe path boundary. There is no migration. Tests must confirm F10's shared digest fixture, recursive listing, symlink behavior, and index-reference findings before F11 relies on them.

## Data flow

1. `ux-designer` writes the index and mockups. F10's index validator checks named paths, while the renderer lists the full renderable set on `/ux/<slug>/`.
2. The controller opens that URL, prints it, and asks for approval in the pane. The page displays HTML screens and F9 terminal panels, including error states.
3. After explicit approval, `settle` runs the strict structural check, computes F10's renderable hash, stamps Approved, writes `settled.json`, and commits it with `ux.md` and `mockups/`.
4. `checkReview` runs the structural check and reads status. Draft returns without touching the manifest. Approved loads and validates the record, recomputes the live renderable hash, classifies each path difference, and returns the settlement state and findings.
5. CLI and MCP expose the same result. The controller returns to iteration when Approved is `changed`, `unhashed`, or `invalid`; after new approval, re-settlement overwrites the manifest.

## Failure handling

- Missing or malformed `ux.md`, invalid index references, or missing named files: preserve `check` findings and refuse `ux_settle`. F10's validator names the offending reference.
- Missing `settled.json` on Approved: report `unhashed`, exit 1. A missing record on Draft is ignored.
- Corrupt, symlinked, or unsafe manifest: report `invalid`, exit 1. Never follow a symlink to read or write outside the review directory.
- Added, changed, or removed renderable: report one `review changed` finding per path, in stable path order, and exit 1. The source remains intact for a designer revision and a new approval.
- Missing or unreadable `mockups/`, an empty renderable set, or a symlink found by F10's walker: `ux_settle` refuses before writing status or a record; `ux_check` returns `invalid` with a path-specific finding, final `settled: invalid`, and exit 1 for Approved reviews. A Draft review keeps `settled: draft` but includes the validation finding and exits 1. Do not claim a settled review or silently classify a whole missing tree as removals.
- Commit failure after staging or writing: surface the git error and do not report success. `settle` restores the prior `ux.md` status and prior manifest bytes (or removes a newly created manifest), so a failed commit does not leave a fresh Approved record in the working tree. Keep the original git error visible if rollback itself fails. A successful commit is the durable approval boundary.

## Risks

- F10 is in a sibling worktree and is not merged yet. Its exported API, safe walker behavior, and exact digest encoding must be checked at merge; F11 must not start a parallel implementation if they differ from this HLD.
- An index parser that misses a malformed path can falsely pass a reference. F10 owns tests for missing, escaped, and unsupported paths; F11 checks that failures propagate through `ux_check` and `ux_settle`.
- A path or hash comparison that uses platform separators or text decoding can miss drift. Use F10's POSIX paths and byte hashes. Test nested additions, removals, and byte edits, including `.txt` and `.ansi` error frames.
- A manifest in the working tree can be hand-edited. It is an integrity snapshot backed by a git approval commit, not a signed statement. A test should prove an Approved review with no record is `unhashed`, not `changed` or silently settled.
- Existing `check` callers expect `Finding[]`. Keep that helper's signature stable and route CLI/MCP review checks through `checkReview`; test both output surfaces and their exit or structured result.
