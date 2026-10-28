# Annotation list with page markers
**Status:** Approved
**Review:** annotator-list-markers
**Source:** e981d80a3034b262b66b7e8f7152151d6265d478; reference screenshots: no

## Flows

### Review existing annotations
1. The reviewer opens the proxied page and opens **Panel** in the fixed bottom-right toolbar. The session list opens in the upper-right and shows annotations for the current page first, followed by groups for other URLs.
2. Current-page pins appear at the matching element or region's top-left. A pin is a small numbered target; its number matches the item number in the list. Pins are only shown for the current page. Clicking a pin focuses and scrolls its list entry into view; focusing an entry highlights its pin and target region. Keyboard users reach pins from their corresponding list entry, without having to tab through page content.
3. Open items are ordered before done items within a page group. **Hide done** filters completed entries across the session. **Other pages** hides or reveals non-current URL groups. These filters do not alter annotation state.

### Create, receive an agent reply, and finish
1. The reviewer selects **Pick** or **Region** in the toolbar, chooses a target on the page, writes a note in the note box, and sends it. The new entry appears as queued while delivery is pending, then delivered after it reaches the server. Failure and retry feedback should preserve the note and make its pending state apparent; the current implementation retries silently, so this is a proposed clarification for evaluation.
2. When the agent addresses the annotation, the entry changes to addressed and displays the agent reply. The completion checkbox becomes checked and the item is labeled **Addressed by agent**. The done pin is dimmed and marked with a check.

### Manual done and reopen
- The reviewer may check an entry at any time to mark it done by hand. Show **Done by you** so that manual completion is distinct from agent completion; do not invent a reply. The pin dims and receives a check mark.
- Unchecking a completed entry reopens it, removes the done-by label/check styling, and returns it to the open portion of its group. Agent reply and addressed delivery state remain visible if present; reopening changes the reviewer's done flag, not the agent's recorded reply/state.

### Navigate pages
- Same-origin navigation updates the current URL group and pins. Keep the session list available, with the new current page's group promoted to the top. Other page groups remain available below it when **Other pages** is enabled.

### Lost anchor
- If an element selector no longer resolves, show a hollow dashed pin at its stored page coordinates, with a visible **moved?** hint. The entry says **Anchor not found** and gives the saved page location. The stale anchor must not be presented as a successful match. Region annotations place their pin at the region's saved top-left corner.

## Screens and states

- Current overlay v0: toolbar and open page-scoped panel with queued, delivered, and addressed examples, replies, and the existing element-not-found treatment — [mockups/current.html](mockups/current.html).
- Proposed session annotation list: current page group, other URL groups, open/done ordering, filters, replies, manual and agent completion, numbered pins, focused item, and lost-anchor fallback — [mockups/list-markers.html](mockups/list-markers.html).
- Note entry: the current live overlay opens a note box after target selection; the static mockups keep it hidden to focus on the reviewed list. Its existing controls are a textarea, Send, and Cancel.
- Loading: on opening or navigating, retain the panel and show a compact loading status for list refresh; avoid blanking existing rows until refreshed. This is a proposed feedback state; the current source fetches and replaces rows after the response.
- Empty: show “No annotations for this page yet” in the current page group, with Pick and Region remaining available. If other-page groups exist, keep them visible below.
- Delivery pending: row is queued. On a failed post, retain the row as queued while retrying; proposed status text should explain that it is waiting to send. The current retry queue has no visible failure message.
- Agent response: addressed badge, checked done box, “Addressed by agent” label, and reply. Delivered without reply remains open unless the reviewer checks it manually.
- Manual completion: checked box and “Done by you” label, optionally alongside a delivered/queued state; no fabricated agent reply.
- Filtered: hide done removes completed rows but does not change their state. Other pages toggle collapses only other URL groups.
- Lost anchor: entry shows “Anchor not found”; hollow dashed numbered pin uses saved coordinates and is labeled “moved?”.
- Focused: the selected list row has an accent outline; the corresponding page pin is visibly emphasized. Hover/focus may use the existing orange target outline.
- Responsive: preserve access to the page and overlay controls on narrow screens; list width is viewport minus 2rem and panel height is capped. Markers should avoid covering text or controls where possible.

## Accessibility

- Keep the overlay's system sans-serif type and white panels with dark text. Keep state labels as text in addition to color: queued, delivered, addressed. Ensure the muted pin style remains identifiable by its number/check and by the nearby done label.
- Give every checkbox an accessible name that includes its annotation number and action (“Mark annotation 2 done” / “Reopen annotation 2”). Use native checkbox controls and visible focus rings.
- Use a logical focus order: toolbar controls, list filters, current-page entries, other-page groups, then page pins reachable from their list entries. Focusing an entry should not force an unexpected context change; pin activation returns focus to its list row.
- Pin buttons need an accessible name with number, annotation text summary, done state, and lost-anchor state as applicable. Pins should be compact and pointer hit targets should be large enough to activate; the overlay root and pin surfaces should intercept clicks only on controls, leaving page content otherwise clickable.
- Communicate list loading and updates through a polite live region. Do not announce every unrelated page change; announce the selected page group and refreshed count. Keep replies associated with their annotation in reading order.
- The annotation panel must scroll independently. At zoom and small viewport sizes, controls and entry text wrap without clipping; provide adequate contrast for badges, focus borders, checkbox states, and dashed lost pins.
- The reviewer can complete all list actions with keyboard alone. Markers are supplemental navigation and never the only way to find or change an annotation.

## Changes from current app

Compared with v0 in `mockups/current.html`, the settled design in `mockups/list-markers.html` adds:

- Expand the panel query from the current URL to the whole review session; group rows by URL, promoting the current URL and allowing other-page groups to be hidden.
- Order open entries ahead of done entries and add a Hide done filter.
- Add a done checkbox independent of the queued/delivered/addressed transport/agent state. Agent addressing checks it and shows the reply; manual checking is labeled “Done by you”; unchecking reopens.
- Add numbered, current-page-only pins and bidirectional focus/highlight between pins and rows. Place region pins at the saved box's top-left.
- Replace the source's “element not found” wording with “Anchor not found” plus moved? treatment and coordinate fallback for lost anchors.
- Add explicit loading, empty, and retry-pending feedback. The current source has no visible loading/error feedback and retries failed sends silently.

## Revisions

v0: Reproduced the current toolbar and page-scoped panel; added a proposed session-wide list with done controls and page markers.
v1: Finalized the UX description for the settled list-markers design; no mockup or design changes.
