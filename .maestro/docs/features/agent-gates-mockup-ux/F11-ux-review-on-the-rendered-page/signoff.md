# Sign-off: F11 ux-review on the rendered page
**Feature:** F11 ux-review on the rendered page (#272)
**Readiness:** Verified
**Readiness note:** S1,S2: /ux/f11-rendered-review/ on worktree serve :27460 lists 4 renderables, frames render

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | A hybrid review supplies HTML UI screens and `.txt`/`.ansi` success and error frames on one rendered page; `ux.md` remains an index and versions/annotator iteration remain available. | manual | y | Unverified | Works |  |
| S2 | Approval opens `open_page({ ref: slug, kind: 'ux' })`, prints the returned serve-origin `/ux/<slug>/` URL, asks for explicit pane approval, settles only after yes, checks after settle, and returns to iteration through ux-designer on “More changes first” or later drift. | manual | y | Unverified | Works |  |
| S3 | Settlement writes deterministic `settled.json` with exact-byte hashes for every renderable file, including unindexed nested files, and commits it together with `ux.md` and `mockups/`; re-settlement replaces the record. | automated | n | Pass |  |  |
| S4 | Adding, byte-changing, or removing any top-level or nested renderable produces `changed` with one sorted, operation-specific finding per path; a missing hashed file is changed, and an `ux.md`-only edit retains the existing changed-since-approval behavior. | automated | n | Pass |  |  |
| S5 | An older Approved review without a record reports `unhashed`; malformed, duplicate, unsorted, inconsistent, unreadable, or symlinked records report `invalid` without following the link. | automated | n | Pass |  |  |
| S6 | Draft reviews ignore stale settlement records and remain `draft`; an absent/unrecognized status cannot pass as a clean draft. | automated | n | Pass |  |  |
| S7 | Missing `mockups/`, an empty renderable set, and symlinked/unreadable renderable trees fail closed: check returns path-specific `invalid`, while settle refuses before changing status or creating a record. | automated | n | Pass |  |  |
| S8 | Refused settlement leaves no new manifest and preserves prior status/manifest; commit failure restores both prior `ux.md` status and manifest bytes while surfacing the git error. | automated | n | Pass |  |  |
| S9 | `ux check` human output prints findings then `settled: <state>`, JSON is exactly `{ findings, settled }`, and exit status is 0 only for clean Draft/settled and 1 for findings, changed, unhashed, or invalid. | automated | n | Pass |  |  |
| S10 | MCP `ux_check` returns the same structured `{ findings, settled }` result for clean, drift, legacy, invalid, and structural-failure states without converting validation findings into a tool invocation error. | automated | n | Pass |  |  |
| S11 | `open_page` with `{ ref: slug, kind: 'ux' }` returns `<serve-origin>/ux/<slug>/`. | automated | n | Pass |  |  |
| S12 | `/ux/<slug>/` lists exactly the recursive renderable set and excludes assets; index validation identifies missing, escaping, and unsupported references by path. These F10-owned behaviors are integration scenarios to verify on F11's branch after merging F10. | automated | n | Pass |  |  |
| S13 | The ux-review skill asks for pane approval on the rendered page, settles only after approval, checks immediately after settle, routes drift to iteration/re-approval, and never edits `ux.md` or `mockups/` itself. | automated | n | Pass |  |  |
| S14 | CLI/MCP review frames include `.txt` and `.ansi` success and error states, and hybrid review guidance keeps both UI and CLI/MCP surfaces together. | automated | n | Pass |  |  |
