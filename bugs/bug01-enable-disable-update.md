# Bug 01 - Enable/Disable Tool Status Not Syncing in Expanded Editor

## Symptoms
When right-clicking on a tool's enabled/disabled status to toggle it, the change is reflected in the UI header immediately. However, when the tool editor is later expanded, the form fields show the old enabled/disabled state instead of the updated state. The underlying data in the `discoveredTools` array is not being properly updated or accessed.

**Expected Behavior**: Right-click toggle → UI updates → Expand editor → Form shows updated enabled/disabled state

**Actual Behavior**: Right-click toggle → UI updates → Expand editor → Form shows original enabled/disabled state

**Console Evidence**: 
- `toolIndex: -1, foundTool: null` - Tool lookup fails in `discoveredTools` array
- `availableToolIds: [undefined, undefined, ...]` - All tool IDs are undefined in the array
- `currentToolEnabled: undefined` - Tool enabled status is undefined when found

## Hypotheses and Null Hypotheses

1. **Hypothesis**: The problem is with the UI synchronization between the header toggle and the expanded editor form
   - **Null Hypothesis**: If the underlying data was correct, both UI elements would show the same state
   - **Status**: DISPROVEN
   - **Evidence**: Console logs show `toolIndex: -1, foundTool: null` indicating the tool isn't found in the data structure at all, not just a UI sync issue

2. **Hypothesis**: The `toggleToolEnabled` function is not updating the underlying `discoveredTools` array
   - **Null Hypothesis**: If the array was being updated correctly, the tool would be found and the enabled status would persist
   - **Status**: DISPROVEN  
   - **Evidence**: Added update code but tool lookup still failed with `toolIndex: -1`, indicating the tool wasn't found in the array at all

3. **Hypothesis**: The tool editor form is using cached/stale data instead of current data from the array
   - **Null Hypothesis**: If we used current data from `discoveredTools`, the form would show updated values
   - **Status**: DISPROVEN
   - **Evidence**: Modified form generation to use current data but lookup returned `undefined` values because the tool wasn't properly stored in the array

4. **Hypothesis**: The tool lookup logic has issues with ID vs name matching
   - **Null Hypothesis**: If we improved the lookup logic to handle both ID and name matching, tools would be found
   - **Status**: DISPROVEN
   - **Evidence**: Enhanced lookup functions but tools still not found because the core issue is that IDs are `undefined` in the `discoveredTools` array

5. **Hypothesis**: The `mergeToolLists` function is not properly preserving tool IDs from the `get_tools` response
   - **Null Hypothesis**: If the merge function correctly preserved IDs, tools would have proper IDs in `discoveredTools`
   - **Status**: DISPROVEN
   - **Evidence**: Enhanced merge function with ID preservation and validation, but console still shows `availableToolIds: [undefined, undefined, ...]` after the fix

6. **Hypothesis**: The `get_tools` response itself doesn't contain proper ID fields
   - **Null Hypothesis**: If `get_tools` returns tools with proper IDs, the merge process should preserve them
   - **Status**: DISPROVEN
   - **Evidence**: Console logs show tools have proper IDs like "joqf1u8lvj2uf", "l11i6be6ptxve", etc. The issue is not missing IDs.

9. **Hypothesis**: The `Enabled` property is `undefined` in the `discoveredTools` array, causing form sync issues
   - **Null Hypothesis**: If tools had proper `Enabled` values, the form would show correct enabled/disabled state
   - **Status**: DISPROVEN
   - **Evidence**: Tool lookup now works successfully (`toolIndex: 14`, `foundTool: {name: "create_agents_record"...}`), but initial `Enabled` values are still `undefined`

10. **Hypothesis**: The tool lookup in `toggleToolEnabled` is failing due to a logic error, not missing data
    - **Null Hypothesis**: If the lookup logic worked correctly, tools would be found and updated
    - **Status**: DISPROVEN  
    - **Evidence**: Tool lookup now works correctly (`toolIndex: 14` instead of `-1`), tools are being found and updated properly

11. **Hypothesis**: The `Enabled` property is not being properly initialized when tools are first loaded into the `discoveredTools` array
    - **Null Hypothesis**: If tools had proper initial `Enabled` values during the merge process, there would be no `undefined` state
    - **Status**: DISPROVEN
    - **Evidence**: Latest logs show the issue is not with `Enabled` values but with missing ID fields in the `discoveredTools` array

12. **Hypothesis**: The `discoveredTools` array contains tools but ALL tools have `undefined` ID values, making ID-based lookups impossible
    - **Null Hypothesis**: If tools had proper ID values preserved from `get_tools`, the lookup would succeed
    - **Status**: CONFIRMED
    - **Evidence**: `availableToolIds: [undefined, undefined, ...]` (45 items) and `toolIndex: -1` when searching for valid `toolId: "joqf1u8lvj2uf"`

7. **Hypothesis**: The `discoveredTools` array is being overwritten or corrupted after the merge process
   - **Null Hypothesis**: If the merge works correctly, the array should maintain proper IDs until the next refresh
   - **Status**: UNTESTED
   - **Evidence**: Need to trace when and how `discoveredTools` is modified after the initial merge

8. **Hypothesis**: There's a timing issue where the toggle happens before the merge is complete
   - **Null Hypothesis**: If the merge completes before any toggle operations, tools should be found with proper IDs
   - **Status**: UNTESTED
   - **Evidence**: Need to verify the sequence of operations and ensure merge completes before UI interactions

## Additional Notes

**Key Insight**: The major data structure and lookup issues have been resolved. The remaining issue is with initial property initialization - the `Enabled` property is not being properly set to boolean values during the merge process.

**Console Evidence of Current Issue**:
```
availableToolIds: [undefined, undefined, undefined, ...] (45)
toolIndex: -1
toolId: "joqf1u8lvj2uf"
```

This shows that all tools in `discoveredTools` have `undefined` ID values, making ID-based lookups impossible even though the tools exist in the array.

**Critical Code Location**: The `mergeToolLists` function in `src/index.js` is not properly preserving the `ID` field from the `get_tools` response during the merge process.

## Current Status

**Major Progress**: Tool lookup and data structure issues have been resolved
**Latest Evidence**: 
- Tool lookup now successful: `toolIndex: 14` (was `-1`)
- Tool found in array: `foundTool: {name: "create_agents_record"...}` (was `null`)
- Data structure intact: `discoveredToolsLength: 46` with proper tools
- **Remaining Issue**: Initial `Enabled` values are `undefined` instead of proper boolean values (`oldEnabled: undefined`)

**Root Cause Identified**: The `mergeToolLists` function is **not preserving the ID field** from the `get_tools` response into the `discoveredTools` array. All 45 tools exist in the array but have `undefined` IDs, making ID-based lookups fail.

**Next Investigation**: Fix the `mergeToolLists` function to ensure it properly preserves the `ID` field from the `get_tools` response during the merge process.

## Testing Protocol

To verify any fix works:

1. **Load tools**: Click "Refresh Tools" to trigger `discoverTools()` → `get_tools` → `mergeToolLists()`
2. **Check console logs**: Look for "Merged tool IDs:" log message showing tools with proper IDs
3. **Test toggle**: Right-click on a tool's enabled/disabled status to toggle it
4. **Verify lookup**: Console should show successful tool lookup instead of `toolIndex: -1`
5. **Test editor sync**: Expand the tool editor after toggling - form should show updated enabled/disabled state

**Success Criteria**:
- Console shows `availableToolIds: [actual-ids...]` instead of `[undefined, undefined, ...]`
- Tool lookup succeeds with `toolIndex: [number]` instead of `-1`
- Editor form shows current enabled/disabled state after right-click toggle
