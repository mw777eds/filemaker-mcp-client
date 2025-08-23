# Bug 02 - Harness buttons unresponsive due to SyntaxError (duplicate const)

## Symptoms
- In the Workflow Harness, none of the buttons respond.
- Browser console shows: "SyntaxError: Cannot declare a const variable twice: 'decoder'".
- This error prevents the script from executing subsequent code, effectively disabling button handlers.

## Hypotheses and Null Hypotheses
1. Hypothesis: Duplicate declarations in connectBranchSSE cause a SyntaxError which halts JS execution.
   - Null Hypothesis: There are no duplicate declarations; error comes from elsewhere.
   - Status: CONFIRMED
   - Evidence: In tests/workflow-harness.js, connectBranchSSE contained duplicated lines:
     - const decoder = new TextDecoder(); let buffer = '';
     - Followed by repeated lines setting state.branch.reader and logs, then redeclaring decoder/buffer again.
     - Fix: removed the duplicated block.

2. Hypothesis: Lack of global error logging hides runtime failures that make UI appear unresponsive.
   - Null Hypothesis: Errors are visible and unrelated to button behavior.
   - Status: CONFIRMED
   - Evidence: Added window.onerror and unhandledrejection logging to surface runtime failures into the harness log, enabling easier diagnosis.

## Additional Notes
- Fix applied: deduplicated decoder/buffer declarations inside connectBranchSSE and added global error and unhandled rejection logging.
- If buttons remain unresponsive, check the harness log for new errors after the fix.
- Next steps if needed:
  - Validate that all automation guards (workflowRunning, workflowGroundUpRunning) reset in error paths.
  - Confirm that DOMContentLoaded wiring occurs (ensure script is loaded once and not cached/stale).
  - Verify CORS/auth issues don’t block initial steps (log shows HTTP status codes for each request).

## Resolution
- Status: CLOSED
- Fixes merged:
  - Removed duplicate const decoder/buffer declarations in connectBranchSSE.
  - Added global window error and unhandledrejection logging into the harness log.
  - Improved harness robustness elsewhere by adding backoff retries and response-body logging for branch SSE connection attempts.
