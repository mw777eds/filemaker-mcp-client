# Bug 03 - Context promotion via transition_context (SSE tools/call) yields invalid Transports.SSE and Static SSE 500 errors

## Summary
After creating a new Context and promoting it via the transition_context tool (JSON-RPC over /messages tied to a base /sse session), the server returns:
- Transports.SSE paths containing org=undefined in tool result payloads
- StaticToken present, but attempts to open Static SSE at both branch and context paths return HTTP 500 "No context found" (even with retries over 15–60 seconds)

This blocks branch-scoped testing and tool calls immediately after promotion and appears when the phase change is performed via SSE tools/call. It matches the known guidance that promotion should use an API method (not SSE) to avoid disappearing/invalid contexts.

## Environment
- Frontend: Vite dev server http://localhost:1234 (Harness at /tests/workflow-harness.html)
- MCP server: https://mcp.connect.claris.com (example orgId: 1252)
- Auth:
  - Global: GET /sse with Authorization: Bearer <token> → /messages with Bearer
  - Static (promoted): GET Transports.SSE with Authorization: Static <StaticToken> → /messages with Static
- Date/time: 2025-08-23 ~10:30 pm local; reproducible across multiple runs

## Steps to Reproduce (clean slate)
1) Purge contexts
   - GET /ctx
   - For each item with an ID, DELETE /ctx/{ctxId} with body { "Stage": "implementation" }
   - Confirm GET /ctx shows only the placeholder with no ID

2) Create a Context with one tool
   - Open global SSE: GET /sse with Bearer; capture sessionId from SSE
   - tools/call preflight_connection with FileMaker creds over /messages?sessionId={global}
   - tools/call add_connection with one script (e.g., GetLayouts) so context has at least one enabled tool
   - GET /ctx, pick new contextId (e.g., 0jronz7o3bkt3)
   - GET /ctx/{ctxId} shows Phase=implementation, Transports.SSE="/org/{orgId}/ctx/{ctxId}/sse", StaticToken=null

3) Promote the Context via tools/call (SSE)
   - tools/call transition_context Phase=evaluation
   - tools/call transition_context Phase=deployment
   - Observe tool result payloads include:
     - Phase updated
     - Transports.SSE sometimes “/org/undefined/ctx/{ctxId}/sse”  ← BUG
     - StaticToken non-empty
   - GET /ctx/{ctxId} may show either the correct org path or still “/org/undefined/...”, depending on timing

4) Create and promote a Branch
   - POST /ctx/{ctxId}/branch (allowed when context is deployment)
   - PATCH /ctx/{ctxId}/branch/{branchId} { "Phase": "evaluation" }

5) Attempt to open Static SSE
   - Branch SSE: GET /org/{orgId}/ctx/{ctxId}/branch/{branchId}/sse with Authorization: Static <StaticToken>
     - Expected: 200 OK; SSE sessionId
     - Actual: 500 {"message":"No context found"} repeatedly (even with backoff)
   - Context SSE:
     - If path shows /org/undefined/... → 500 {"message":"Invalid token"} (invalid path)
     - If using /org/{orgId}/ctx/{ctxId}/sse → 500 {"message":"No context found"}

## Expected Behavior
- transition_context results include Transports.SSE with a valid orgId
- Static SSE endpoints (context and branch) are ready shortly after promotion; GET with Static returns 200 and yields a sessionId
- POST /messages?sessionId={staticSessionId} with Static works

## Actual Behavior
- transition_context tool results frequently include Transports.SSE with org=undefined
- Static SSE GET on both branch and context paths return 500 "No context found" for extended periods despite retries
- Global /sse (Bearer) keeps working but may start a fresh default context, diverging from the promoted context

## Evidence (selected log lines)
- Correct values prior to failure:
  - GET /ctx/0jronz7o3bkt3 → Phase: "deployment", Transports.SSE: "/org/1252/ctx/0jronz7o3bkt3/sse", StaticToken: "..."
  - POST /ctx/0jronz7o3bkt3/branch → ID "ntkbpdx8x0y57", Transports.SSE: "/org/1252/ctx/0jronz7o3bkt3/branch/ntkbpdx8x0y57/sse", StaticToken "..."
  - PATCH /ctx/0jronz7o3bkt3/branch/ntkbpdx8x0y57 { Phase: "evaluation" } → OK
- Tool result anomalies:
  - transition_context → evaluation returns Transports.SSE "/org/undefined/ctx/0jronz7o3bkt3/sse", StaticToken "..."
  - transition_context → deployment returns Transports.SSE "/org/undefined/ctx/0jronz7o3bkt3/sse", StaticToken "..."
- Static SSE failures:
  - GET /org/1252/ctx/0jronz7o3bkt3/branch/ntkbpdx8x0y57/sse → 500 {"message":"No context found"} (repeated with backoff)
  - GET /org/1252/ctx/0jronz7o3bkt3/sse → 500 {"message":"No context found"}
  - GET /org/undefined/ctx/0jronz7o3bkt3/sse → 500 {"message":"Invalid token"}

## Impact
- Cannot reliably open Static SSE after promotion via tools/call (SSE), blocking branch-scoped workflows and tests.

## Hypotheses
1. Payload bug in transition_context response
   - orgId not interpolated, producing /org/undefined/... in Transports.SSE in tool responses.
2. Route readiness race
   - Static SSE routes are not provisioned when transition_context returns; repeated 500s persist beyond typical readiness windows.
3. Token scoping mismatch
   - StaticToken appears valid but server may require a specific sequence (e.g., context static SSE connection before branch), or token is scoped differently than indicated.

## Workarounds
- Use a non-SSE API to perform context promotion (as previously recommended) to avoid contexts “disappearing” and returning undefined org paths in Transports.SSE.

## What to fix (recommendations)
- Ensure transition_context returns valid Transports.SSE always (never org=undefined).
- Guarantee Static SSE route readiness before responding (or provide an explicit readiness indicator).
- Clarify StaticToken scoping (context vs branch) and ensure GET /ctx/{ctxId} consistently reflects usable paths/tokens immediately after promotion.
- Document that clients should disconnect base /sse after promotion and continue with the provided Transports.SSE using Static.

## Reproduction Script Outline
- Open /sse (Bearer) → tools/call add_connection → tools/call transition_context to evaluation → deployment → POST branch → PATCH branch to evaluation → GET Static SSE at branch and context paths → observe 500s / undefined org.
