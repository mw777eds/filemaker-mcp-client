# Bug 01 - Enable/Disable Tool Status Not Syncing in Expanded Editor

## Symptoms
When right-clicking on a tool's enabled/disabled status to toggle it, the change is reflected in the UI header immediately. However, when the tool editor is later expanded, the form fields show the old enabled/disabled state instead of the updated state. The underlying data in the `discoveredTools` array is not being properly updated or accessed.

**Expected Behavior**: Right-click toggle → UI updates → Expand editor → Form shows updated enabled/disabled state

**Actual Behavior**: Right-click toggle → UI updates → Expand editor → Form shows original enabled/disabled state

**Console Evidence**: 
- `toolIndex: -1, foundTool: null` - Tool lookup fails in `discoveredTools` array
- `availableToolIds: [undefined, undefined, ...]` - All tool IDs are undefined in the array
- `currentToolEnabled: undefined` - Tool enabled status is undefined when found

## Assumptions

1. **Assumption**: The `toggleToolEnabled` function was not updating the underlying `discoveredTools` array
   - **Null Hypothesis**: If the array was being updated correctly, the tool would be found and the enabled status would persist
   - **Test**: Added code to update `discoveredTools[toolIndex].Enabled = newEnabled` in `toggleToolEnabled`
   - **Result**: Tool lookup still failed with `toolIndex: -1`, indicating the tool wasn't found in the array at all

2. **Assumption**: The `generateToolEditor` function was using stale tool data instead of current data
   - **Null Hypothesis**: If we used current data from `discoveredTools`, the form would show updated values
   - **Test**: Modified `generateToolEditor` to look up current tool state from `discoveredTools` array
   - **Result**: Lookup returned `undefined` values because the tool wasn't properly stored in the array

3. **Assumption**: The tool editor form was cached and not regenerating with fresh data
   - **Null Hypothesis**: If we regenerated the form each time it was expanded, it would show current data
   - **Test**: Modified `toggleToolEditor` to regenerate form HTML with `generateToolEditor(currentTool)` on expansion
   - **Result**: Still showed stale data because the underlying tool data in `discoveredTools` had undefined values

4. **Assumption**: The tool lookup was failing due to ID vs name matching issues
   - **Null Hypothesis**: If we improved the lookup logic to handle both ID and name matching, tools would be found
   - **Test**: Enhanced lookup functions to try ID matching first, then fall back to name matching
   - **Result**: Tools still not found because the core issue is that IDs are `undefined` in the `discoveredTools` array

## Attempted Fixes

### Fix Attempt 1: Update discoveredTools Array in toggleToolEnabled
- **Change Made**: Added code to find and update the tool in `discoveredTools` array when toggling enabled status
- **Expected Result**: Tool enabled status would persist in the array and be available when expanding editor
- **Actual Result**: Tool lookup failed with `toolIndex: -1` because tool wasn't found in array
- **Why It Failed**: The fundamental issue is that tools in `discoveredTools` don't have proper IDs, so lookup by ID fails

### Fix Attempt 2: Use Current Tool Data in generateToolEditor
- **Change Made**: Modified `generateToolEditor` to look up current tool from `discoveredTools` instead of using passed tool parameter
- **Expected Result**: Form would show current enabled/disabled state from the array
- **Actual Result**: Current tool lookup returned `undefined` values for enabled status
- **Why It Failed**: Tools in `discoveredTools` array have malformed data structure with missing or undefined IDs

### Fix Attempt 3: Regenerate Editor Form on Expansion
- **Change Made**: Modified `toggleToolEditor` to always regenerate form HTML when expanding using current tool data
- **Expected Result**: Fresh form would be generated with current tool state each time
- **Actual Result**: Form still showed stale data because source data was corrupted
- **Why It Failed**: The regeneration works, but it's using corrupted data from `discoveredTools` where IDs are undefined

### Fix Attempt 4: Improve Tool Lookup Logic
- **Change Made**: Enhanced lookup functions to try multiple matching strategies (ID first, then name matching)
- **Expected Result**: Tools would be found even if ID matching failed
- **Actual Result**: Lookup still failed because the core data structure issues weren't resolved
- **Why It Failed**: Better lookup logic can't fix the underlying problem that the `discoveredTools` array contains tools with `undefined` IDs

## Next Steps

1. ✅ **COMPLETED - Fix the mergeToolLists function**: Fixed the root cause where the ID field was not being properly preserved during merge. Enhanced the merge logic to:
   - Always preserve `completeTool.ID` as the authoritative ID source
   - Add validation warnings when tools have missing IDs
   - Use dual naming conventions (`name`/`Name`) for compatibility
   - Add detailed logging of merged tool IDs for debugging

2. ✅ **COMPLETED - Add data validation**: Added validation logging and error reporting when tools are missing required fields during merge process.

3. **PENDING - Verify data structure consistency**: Need to test that after the merge fix, all tools in `discoveredTools` have proper ID, Name, and Enabled fields.

4. **PENDING - Test the complete flow**: After fixing the merge, test the complete flow: get_tools → merge → toggle enabled → expand editor to verify the fix works end-to-end.

## Fix Implementation Details

### Changes Made to mergeToolLists Function:
- **Enhanced ID preservation**: Always use `completeTool.ID` as the authoritative source
- **Added validation**: Console warnings and log messages when tools have missing IDs  
- **Improved field mapping**: Ensure both `name`/`Name`, `description`/`Description`, `inputSchema`/`InputSchema` are properly set
- **Better debugging**: Added detailed logging of merged tool IDs and structure

### Expected Result:
After this fix, the `discoveredTools` array should contain tools with proper IDs, allowing the `toggleToolEnabled` function to successfully find and update tools, and the `toggleToolEditor` function to properly regenerate forms with current data.

## Additional Notes

**Key Insight**: The issue is not with the UI update logic or form generation, but with the fundamental data structure. The `discoveredTools` array contains tools with `undefined` IDs, making all ID-based lookups fail.

**Console Evidence of Root Cause**:
```
availableToolIds: [undefined, undefined, undefined, ...]
```

This clearly shows that the merge process is not preserving the ID field from the `get_tools` response into the `discoveredTools` array.

**Critical Code Location**: The `mergeToolLists` function in `src/index.js` around line 1600-1700 is where the data corruption occurs.

## Testing the Fix

To verify this fix works:

1. **Load tools**: Click "Refresh Tools" to trigger `discoverTools()` → `get_tools` → `mergeToolLists()`
2. **Check console logs**: Look for "Merged tool IDs:" log message showing tools with proper IDs
3. **Test toggle**: Right-click on a tool's enabled/disabled status to toggle it
4. **Verify lookup**: Console should show successful tool lookup instead of `toolIndex: -1`
5. **Test editor sync**: Expand the tool editor after toggling - form should show updated enabled/disabled state

**Success Criteria**:
- Console shows `availableToolIds: [actual-ids...]` instead of `[undefined, undefined, ...]`
- Tool lookup succeeds with `toolIndex: [number]` instead of `-1`
- Editor form shows current enabled/disabled state after right-click toggle
