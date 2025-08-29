# Bug 01 - Inactive connection tools not visible on initial context load (Implementation phase)

## Symptoms
- When a context is first loaded and the context phase is Implementation, the inactive (disabled) connection tools do not appear in the "Available Tools" list.
- After manually invoking the `get_connection_based_tools` tool (e.g., via the new "Get FM Tools" button or other triggers), the inactive tools then appear as expected.
- Drawer behavior: The bottom Tools Drawer generally shows all tools after its own discovery flow, but initial management panel render misses disabled tools until the complete list is fetched.

Observed impact:
- Users cannot toggle or edit disabled connection tools on initial context load during Implementation until they manually trigger loading the complete tool list.
- Confusing UX: appears as if tools are missing until a subsequent background fetch completes.

## Hypotheses and Null Hypotheses

1. Hypothesis: Race condition between tools/list and get_connection_based_tools causes initial render to use partial (enabled-only) list.
   - Null Hypothesis: Even if `get_connection_based_tools` completes first (or we gate rendering), the initial render still shows partial results.
   - Status: TESTING
   - Evidence:
     - Current flow sends tools/list first, then schedules `get_connection_based_tools` 1s later.
     - In Implementation, `processToolsResponse` gates with a placeholder until `__completeToolsLoaded` is true, but we still see cases where initial panel shows enabled-only until a manual trigger.

2. Hypothesis: After merging the complete list, a subsequent tools/list SSE response overwrites `discoveredTools` back to the enabled-only set.
   - Null Hypothesis: Once `__completeToolsLoaded` is true, subsequent tools/list responses do not overwrite merged results and UI remains complete.
   - Status: TESTING
   - Evidence:
     - `processToolsResponse` assigns `discoveredTools = tools` at the top when handling tools/list.
     - We set `window.__completeToolsLoaded = true` only after merging get_connection_based_tools. There is no guard preventing later tools/list events from overriding the merged dataset.

3. Hypothesis: Phase detection timing is late; `CLIENT_PHASE` is still not “implementation” at the time tools render, so UI filters disabled tools.
   - Null Hypothesis: If `CLIENT_PHASE` is confirmed as “implementation” before rendering the tools list, the UI still filters disabled tools.
   - Status: TESTING
   - Evidence:
     - `loadContextDetails` updates `CLIENT_PHASE` and calls `ensureCompleteToolsList()` when Implementation is detected.
     - However, `discoverTools()` may render before phase normalization completes, leading to a filtered list on first paint.

4. Hypothesis: `__completeToolsLoaded` flag reset or not set early enough; render proceeds before it’s true and never re-renders.
   - Null Hypothesis: Logs show `__completeToolsLoaded` transitions to true before the first visible render, yet disabled tools still do not appear.
   - Status: TESTING
   - Evidence:
     - We explicitly reset `window.__completeToolsLoaded = false` before tools/list and set to true only in get_connection_based_tools response path.
     - There are re-renders via `processToolsResponse`, but ordering might still cause a partial update to “win.”

5. Hypothesis: Merge logic works, but UI rendering paths sometimes choose the non-merged dataset in Implementation.
   - Null Hypothesis: When `__completeToolsLoaded` is true, all code paths always prefer the merged list for display.
   - Status: TESTING
   - Evidence:
     - Left panel: `processToolsResponse` prefers merged results only when `__completeToolsLoaded` and uses a placeholder otherwise, but later assignments to `discoveredTools` may be partial.
     - Drawer: `discoverToolsInDrawer` merges reliably, so disabled tools appear more consistently there.

6. Hypothesis: Misclassification of developer tools vs connection tools causes missing items due to filtering.
   - Null Hypothesis: Items that are missing are not erroneously included in `DEVELOPER_TOOL_NAMES`.
   - Status: UNTESTED
   - Evidence:
     - No specific instances confirmed yet; logging currently prints names and statuses to verify classification.

## What’s in place (attempts so far)
- Discover flow:
  - `discoverTools()` posts tools/list then schedules `get_connection_based_tools` via `callGetToolsForComplete()`.
  - `window.__completeToolsLoaded` starts false and becomes true only after merging the complete list.
- Implementation gating:
  - In `processToolsResponse` (left panel): if phase = Implementation and not complete, render a loading placeholder and return early to avoid showing partial results.
  - In `loadContextDetails()`: when phase = Implementation, call `ensureCompleteToolsList()` which retries until a sessionId is ready and then calls `callGetToolsForComplete()`.
  - In the Drawer: `discoverToolsInDrawer()` always merges `get_connection_based_tools` results for the context-scoped session; `renderToolsListsInDrawer()` shows all in Implementation.
- Merging:
  - `mergeToolLists(basicTools, completeTools)` preserves IDs, Enabled=false, and adds missing tools.

## Current evidence and logs
Latest run (timestamps elided):
- Phase set early: [Phase] loadContextDetails prev=management → next=implementation (before tools traffic).
- ensureCompleteToolsList fired immediately; get_connection_based_tools posted (inFlight=true).
- discoverTools then posted tools/list; we intentionally skipped resetting __completeToolsLoaded due to inFlight=true.
- tools/list payload applied: LIST dataset (count=21).
- A second get_connection_based_tools was still posted by discoverTools (duplicate; inFlight was true).
- COMPLETE dataset merged (count=23); applied twice (as expected when we re-process to ensure render).

Implications:
- Phase detection timing (H3) appears OK (DISPROVEN for this run).
- Post-merge overwrite (H2) not observed; after COMPLETE, we didn’t see a LIST overwriting it (DISPROVEN for this run).
- Race/order (H1) persists: LIST applied before COMPLETE, which matches expected behavior; UI still needs to reliably gate partial renders in Implementation until COMPLETE is ready (PARTIALLY CONFIRMED).
- Gating signal did not appear in logs (“Gate: Implementation … deferring render”), suggesting the management-panel tools list may not have been mounted yet or an alternate render path bypassed gating (H5 remains POSSIBLE).

## Proposed plan (next steps)
1. Guard against post-merge overwrite:
   - In `processToolsResponse`, if `__completeToolsLoaded` is true and the incoming payload is from tools/list (enabled-only), merge rather than overwrite, or ignore overwriting fields that drop IDs/Enabled states.
   - Add a monotonic timestamp (e.g., `window.__toolsListTs`, `window.__completeToolsTs`) and only prefer the most recent authoritative dataset (complete list wins unless newer complete arrives).

2. Enforce gating on first render in Implementation:
   - If phase is Implementation and `__completeToolsLoaded` is false, show loading placeholder and do not render any partial connection tools; schedule a re-render on completion. This is in place but verify there is no alternate path that still renders partial lists.

3. Stabilize phase before initial tools render:
   - When initializing with a known CTX_ID, delay the first tools render until after `loadContextDetails()` resolves or a short timeout, ensuring `CLIENT_PHASE` is accurate.

4. Instrumentation:
   - Add logs/timestamps:
     - When setting `CLIENT_PHASE` and before rendering tools.
     - When setting/clearing `__completeToolsLoaded`.
     - When assigning to `discoveredTools`, include counts (enabled/all) and whether dataset includes IDs.

5. Verification cases:
   - Initial load with known CTX_ID in Implementation should render all tools without user action.
   - Switching between contexts where one is Implementation and one is Evaluation should behave correctly (Implementation shows all, Evaluation filters disabled).
   - Drawer and left panel should be consistent after complete list is loaded.

## Acceptance Criteria
- On initial load where the selected context is in Implementation:
  - The “Available Tools” list shows all connection tools (enabled + disabled), with correct Enabled status and IDs, without requiring manual execution of `get_connection_based_tools`.
- Subsequent SSE tools/list events do not regress the list (no disappearance of disabled tools after they have shown).
- Switching contexts/phases maintains correct visibility (Implementation = all, non-Implementation = enabled only).
- Drawer and management panel lists agree once complete list is available.

## Reproduction Steps
1. Initialize the client with valid MCP_SERVER and AUTH_TOKEN; ensure there is at least one context in Implementation with some disabled tools.
2. Select the Implementation context (or rely on auto-select if available).
3. Observe the left panel tools:
   - Expected: All connection tools visible.
   - Actual: Only enabled tools visible until `get_connection_based_tools` runs manually or via some later trigger.

## Additional Notes
- Drawer logic is generally correct due to its own merge procedure; the management panel is more susceptible to the race/overwrite issue.
- DEVELOPER_TOOL_NAMES in use: ensure no connection tools are misclassified.
- No code changes in this bug note; this document guides the next safe, minimal changes to stabilize rendering without regressing other features.

## Debugging instrumentation (console) added
To avoid altering functionality while gathering evidence, we added console logs with clear tags:
- [Phase] loadContextDetails: when a context’s phase is detected/updated (prev → next).
- [Tools] discoverTools / callGetToolsForComplete / processToolsResponse:
  - Tracks when LIST vs COMPLETE datasets are applied and their timestamps (__toolsListTs, __completeToolsTs).
  - Notes when Implementation gating defers rendering until COMPLETE is available.
  - Summarizes what will render (counts) for Implementation vs Non-Implementation paths.
- [SSE] Received tools payload / tool execution payload: raw SSE routing events and payload summaries.

These logs are in addition to the UI Activity Log entries and do not change behavior.

## What to capture and share
- Open DevTools Console before loading/choosing a context.
- Steps:
  1) Load the page and initialize the client (provide config as usual).
  2) Select or auto-select an Implementation-phase context and wait ~10 seconds.
- Copy the Console output around the first 10–15 seconds, especially lines containing:
  - [Phase], [Tools], [SSE]
- If, initially, disabled tools are missing and later appear, capture the logs spanning that transition.

## Expected diagnostics from logs
- Ordering between:
  - [SSE] tools payload
  - [Tools] processToolsResponse: LIST dataset applied
  - [Tools] callGetToolsForComplete: posting request
  - [SSE] tool execution payload (get_connection_based_tools)
  - [Tools] processToolsResponse: COMPLETE dataset applied
- Whether Implementation gating message appears before any partial render.
- Whether a LIST dataset arrives after COMPLETE and triggers an overwrite/merge (we log merges too).

Once we have this trace, we can confirm or reject Hypotheses 1–4 and lock down a robust, minimal fix.
