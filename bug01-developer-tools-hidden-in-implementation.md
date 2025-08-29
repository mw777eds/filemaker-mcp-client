# Bug 01 - Developer Tools Hidden in Implementation Phase

## Symptoms
Developer tools are not showing in the drawer when a context is in implementation phase, even though they should be visible. This happens after:
1. Loading a new context
2. Running preflight on that context  
3. Creating a new connection
4. Selecting the context again

The drawer only shows connection tools, not developer tools, despite the context being in implementation phase. Reloading the page doesn't fix the issue.

## Hypotheses and Null Hypotheses

1. **Hypothesis**: The CLIENT_PHASE global variable is being set incorrectly or not updated properly when switching contexts
   - **Null Hypothesis**: CLIENT_PHASE accurately reflects the actual context phase from the server
   - **Status**: DISPROVEN
   - **Evidence**: Console logs show CLIENT_PHASE is correctly set to "implementation". The issue is elsewhere.

2. **Hypothesis**: There's a race condition between context loading and drawer rendering where phase detection happens before context details are fully loaded
   - **Null Hypothesis**: Phase detection and drawer rendering happen in the correct sequence with complete data
   - **Status**: DISPROVEN
   - **Evidence**: Console logs show proper sequence: context details loaded, phase set to implementation, then drawer opened.

3. **Hypothesis**: The extractPhaseFromObject function is not correctly parsing the phase from the context details response
   - **Null Hypothesis**: extractPhaseFromObject correctly identifies the phase from server responses
   - **Status**: DISPROVEN
   - **Evidence**: Console logs show phase correctly extracted as "implementation".

4. **Hypothesis**: Multiple parts of the code are updating CLIENT_PHASE simultaneously, causing the wrong phase to be set during drawer rendering
   - **Null Hypothesis**: CLIENT_PHASE is only updated by the intended code paths and maintains consistency
   - **Status**: DISPROVEN
   - **Evidence**: Console logs show CLIENT_PHASE remains consistently "implementation".

5. **Hypothesis**: The drawer is incorrectly using REST tools for implementation contexts instead of context-scoped SSE sessions
   - **Null Hypothesis**: The drawer correctly uses context-scoped SSE for implementation contexts and only uses REST for deployment contexts
   - **Status**: CONFIRMED
   - **Evidence**: Console logs show "[Drawer] REST tools fetched" for an implementation context (8bw672z5c51bn), when it should be using context-scoped SSE session. The drawer fetched only 10 REST tools instead of the 26 tools available via global SSE. The ensureDrawerSessionForContext function is returning false, causing fallback to REST instead of using global tools for implementation contexts.

## Root Cause
The drawer logic correctly identifies that implementation contexts should use context-scoped SSE, but when `ensureDrawerSessionForContext` fails (likely due to missing Transports.SSE or StaticToken in the context details), it falls back to REST tools instead of using the global `discoveredTools` array. For implementation contexts, the drawer should use global tools when context-scoped SSE is unavailable, not REST tools.

## Final Analysis
Console logs confirm the drawer is fetching REST tools (10 tools) instead of using the global SSE session tools (26 tools). The `ensureDrawerSessionForContext` function returns false, triggering the REST fallback path. However, the fix to use global tools for implementation contexts is not working because the drawer is still calling `fetchContextToolsViaREST` instead of using `discoveredTools`.

## Additional Notes
The issue specifically affects the renderToolsListsInDrawer() function which checks `(CLIENT_PHASE || '').toLowerCase() === 'deployment'` to decide whether to hide developer tools. The logic is correct for deployment phase, but something is causing implementation phase contexts to be treated as deployment.
