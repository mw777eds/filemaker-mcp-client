# MCP Client — Working Notes (Contexts, Branches, Connections, Transports)

Purpose
- Capture our current understanding of how Contexts, Branches, Connections, and Transports work in MCP, and how the client should behave.
- This is a living document we will refine through testing and developer confirmation.

Scope of this doc
- Which SSE URL to use (global vs branch-scoped) and which Authorization header to send.
- How phases and branch promotion affect transports/tokens.
- What we’ll implement in the UI over incremental steps.
- Open questions and a concrete test plan to validate behaviors.

---

Key terminology (as we use it)
- Context
  - The “workspace” the LLM will use. Owns Tools, Prompts, Resources, Connections, and Branches.
  - Has a lifecycle Phase: one of ["implementation", "evaluation", "deployment", "maintenance"].
- Branch
  - A track/version within a Context. Branches also have a Phase.
  - Day-to-day operations (promote, evaluate, deploy) are branch-centric.
- Connection
  - A configured link to an external system (e.g., FileMaker Server).
  - Adds connection-based Tools to the Context (CRUD/script tools).
- Tools
  - Callable functions (developer/admin tools and connection-based tools).
- Transport
  - Network entrypoint(s) to communicate via SSE and JSON-RPC.
  - For promoted branches (non-implementation), the server returns a branch-scoped SSE path and a Static token.

---

Phases (and current rules we believe)
- Allowed phases: implementation, evaluation, deployment, maintenance.
- Only one Implementation branch can exist per Context at any given time.
- When an Implementation branch is promoted (e.g., to evaluation or deployment), the “Implementation slot” frees up. Next time you enter the Context, you’ll create a new Implementation branch to continue work.
- Changing Branch phase uses REST:
  - PATCH /ctx/{ctxId}/branch/{branchId} with body { "Phase": "<one of the four>" }.
- Branch creation requires the Context to be in deployment (tested): server returns 400 "Only deployed context can be branched" if attempted earlier.
- Changing Context phase uses a Tool (transition_context) via JSON-RPC over /messages (not a REST PATCH in the YAML).
- Unknown (to verify): Can multiple branches of the same Context be in deployment simultaneously? We will test and document.

---

SSE and /messages selection (critical behavior)
- Global (context-wide) session
  - URL: base “/sse” endpoint (e.g., https://host/sse)
  - Auth: Authorization: Bearer <token> (standard auth)
  - When to use:
    - Before selecting a specific promoted branch.
    - When in Implementation (no branch-scoped transport/token yet).
    - For general management/developer tools.

- Branch-scoped session (for promoted branches)
  - Provided by server when a branch is promoted (evaluation/deployment/maintenance).
  - Example context/branch details shape (illustrative):
    ```
    {
      "ID": "cu482y1wqxepz",
      "Phase": "evaluation",
      "Transports": { "SSE": "/org/{orgId}/ctx/{ctxId}/sse" },
      "StaticToken": "..."
    }
    ```
  - URL: https://host{Transports.SSE} (note org and ctx are part of the path)
  - Auth: Authorization: Static <StaticToken>
  - Behavior:
    - Opening this SSE stream yields a branch-specific sessionId (via SSE event).
    - All JSON-RPC tool calls for that branch must use the same auth and session:
      - POST https://host/messages?sessionId={branchSessionId}
      - Authorization: Static <StaticToken>
    - This session is isolated from the global session.

Routing rule (client perspective)
- If the active target is Implementation (or no branch selected):
  - Use global SSE (MCP_SERVER ending in /sse) with Bearer auth.
- If the active target is a promoted branch (phase != implementation) AND we have Transports.SSE + StaticToken:
  - Use branch-scoped SSE and Static auth for both SSE and /messages posts.
- The UI will make this explicit via a toggle/indicator to show which session is active (global vs branch).

---

Authorization matrix (summary)
- Global SSE and messages:
  - SSE: GET /sse with Authorization: Bearer <token>
  - Messages: POST /messages?sessionId={globalSessionId} with Authorization: Bearer <token>
- Branch-specific SSE and messages:
  - SSE: GET /org/{orgId}/ctx/{ctxId}/sse with Authorization: Static <StaticToken>
  - Messages: POST /messages?sessionId={branchSessionId} with Authorization: Static <StaticToken>

Notes
- Using a branch’s Static token with the global /sse is not valid; use a context/branch transport path instead.
- Branch SSE with Bearer is confirmed to work in our environment; Static may be intended for CLI/LLM usage. Prefer Bearer for branch SSE in the client and harness.
- After a context transitions off implementation (to evaluation or deployment), do not reconnect via the base /sse (Bearer) for that workflow. Use the provided Transports.SSE path (org/ctx[/branch]) and the matching Authorization scheme for that session. Reconnecting to base /sse can establish a fresh default context and diverge from the intended one.
- Immediately after promoting a branch, the branch SSE endpoint may temporarily be unavailable. The harness now attempts a single connection after a short delay (6s). If Static is used and fails, it falls back to Bearer; in practice, Bearer succeeds while Static often returns server errors.
- Maintenance phase changes currently return HTTP 400 "not implemented"; the harness avoids this phase during automated runs.

---

REST endpoints we rely on (from the YAML)
- Contexts:
  - GET /ctx — list contexts (used in “Select Context” modal)
  - GET /ctx/{ctxId} — context details (read Phase; may include Transports/StaticToken in promoted states)
  - DELETE /ctx/{ctxId} — remove context (out of scope for now)
  - Optional SSE: GET /org/{orgId}/ctx/{ctxId}/sse (context-level stream)
- Branches:
  - GET /ctx/{ctxId}/branch — list branches (used in Branches panel)
  - POST /ctx/{ctxId}/branch — create branch
  - PATCH /ctx/{ctxId}/branch/{branchId} — update branch (Phase)
  - DELETE /ctx/{ctxId}/branch/{branchId} — remove branch
  - GET /org/{orgId}/ctx/{ctxId}/branch/{branchId}/sse — branch events (not yet used in UI)

Messaging (JSON-RPC tools)
- SSE establish:
  - GET /sse (global) OR GET {Transports.SSE} (branch)
- Tools call:
  - POST /messages?sessionId=… with body:
    ```
    {
      "jsonrpc": "2.0",
      "id": 1,
      "method": "tools/call",
      "params": {
        "name": "<tool_name>",
        "arguments": { ... }
      }
    }
    ```
  - Use the same auth scheme as the SSE you opened (Bearer for global, Static for branch).

---

What we have implemented in the client so far
- Global session SSE with Bearer auth (existing).
- Context selection modal, auto-select Implementation context on first load.
- Phase indicator synchronized to selected Context (GET /ctx/{ctxId}).
- Read-only Branches panel (GET /ctx/{ctxId}/branch) with details.
- REST helper (apiFetch) and state for ORG_ID/CTX_ID.

What we plan to add next (baby steps)
1) In Branch inspector (read-only):
   - Display Transports.SSE and StaticToken (masked, with copy/reveal).
   - “Connect to this Branch” button (opens branch-scoped SSE and shows status + sessionId).
   - No routing of tool calls yet — read-only connection to validate behavior.
2) Add a small UI toggle to route tool calls to the active branch session once the above is stable.
3) Add Branch Phase editor (dropdown → PATCH) with post-success refresh.
4) Optional: After promoting to deployment, if no Implementation branch exists, offer to create a new one (POST /ctx/{ctxId}/branch).

---

Assumptions to validate with developers
- Exactly one Implementation branch per Context at any time (enforced by server).
- Multiple branches can be in deployment simultaneously (or not). If not, what is the server’s behavior when promoting a second branch to deployment (error vs auto-demote previous)?
- The Transports and StaticToken shown at the Context details level are per-branch artifacts (or are they context-level and reused across branches at the same phase?). Our current assumption: they are branch-scoped.
- The Static token’s lifetime and rotation rules (when regenerated? per promotion? revocation flow?).
- Whether Context-level SSE (GET /org/{orgId}/ctx/{ctxId}/sse) is different from Branch-level SSE (…/branch/{branchId}/sse) in payload and intended use.

---

Test plan (quick)
1) Implementation auto-select
   - Ensure on first load the client picks the single Implementation context if CTX_ID is not provided.
2) Branch list and details
   - GET /ctx/{ctxId}/branch, open a branch, confirm Phase and timestamps.
3) Promotion to evaluation
   - PATCH branch → { Phase: "evaluation" }.
   - Fetch Context/Branch details; confirm Transports.SSE and StaticToken are present.
   - Open branch SSE with Static auth and observe sessionId.
4) Tool call within branch session
   - POST /messages?sessionId={branchSessionId} with Static token; verify the tool result returns on the branch SSE.
5) Deployment multiplicity
   - Promote two branches to deployment (if possible) and GET branches to confirm whether multiple deployment branches can coexist.
6) Implementation slot behavior
   - After promoting the only Implementation branch, verify that creating a new branch yields Implementation.

---

Client logic proposal (high-level)
- Pick SSE target on demand:
  - If a branch with Transports/StaticToken is “connected”, prefer that session for tool calls (explicit UI toggle).
  - Otherwise, use the global session.
- Keep both sessions independent; show which one is active in the status bar.
- Ensure the Authorization header always matches the session type.

---

Risks and edge cases
- Using wrong auth scheme against the wrong SSE path (Bearer vs Static) will fail; we should surface clear errors.
- Branch details payload shapes may vary (ID/Id/id, Phase/phase/Stage/stage); we normalize keys (already implemented).
- If Transports.SSE or StaticToken is missing immediately after promotion due to eventual consistency, a short retry (or manual Refresh) should resolve.

---

Testing harness usage
- Files: tests/workflow-harness.html and tests/workflow-harness.js
- Provide config via FileMaker:
  - Call window.setHarnessConfig(JSON.stringify({
      MCP_SERVER: "https://host/sse",
      AUTH_TOKEN: "xxxxx",        // Bearer token (raw)
      ORG_ID: "01",
      CTX_ID: ""                  // optional starting context
    }))
  - The harness persists config to localStorage (key: mcp-harness-config).
- Capabilities exercised:
  1) Global SSE establish (Bearer) → capture sessionId.
  2) GET /ctx → choose or verify context.
  3) GET /ctx/{ctxId} → read Phase.
  4) transition_context → evaluation/deployment (JSON-RPC via /messages).
  5) POST /ctx/{ctxId}/branch → create.
  6) GET /ctx/{ctxId}/branch → list.
  7) PATCH /ctx/{ctxId}/branch/{branchId} → Phase changes.
  8) After promotion, read Transports.SSE + StaticToken.
  9) Branch SSE establish (Bearer) → capture sessionId.
  10) POST /messages?sessionId={branch} with Bearer → tools/list.
- Note: Maintenance currently returns HTTP 400 "not implemented"; automated runs avoid this phase until server support is available.

Automated tests implemented
- Multi-Branch Evaluation Isolation Test
  - Purpose: Verify two branches can be in evaluation simultaneously and that SSE/message routing is isolated per branch.
  - Method: Create A → evaluation; create B → evaluation; connect branch SSE for both with Bearer; send tools/list and distinct tools; assert responses appear only on the corresponding stream.
  - Pass criteria: Both branches increment tools/list counts independently; no cross-talk observed.
- Deployment Exclusivity Test (“last man wins”)
  - Purpose: Confirm only one Deployment branch can be active per context and that deploying a second branch replaces the first.
  - Method: With context in deployment, create A and B (move both to evaluation), deploy A, then deploy B; list branches after each deploy.
  - Pass criteria: After deploying A, exactly one branch (A) is in deployment; after deploying B, exactly one branch (B) is in deployment.
- Tools by Phase Survey
  - Purpose: Document which tools are exposed in each phase/session type (Global in deployment, Branch in evaluation, Branch in deployment), especially developer tools like get_connection_based_tools.
  - Method: Connect Global SSE (context=deployment) and record tools/list; create a branch and move to evaluation, connect branch SSE and record tools/list; promote the same branch to deployment, reconnect and record tools/list again.
  - Output: Harness records per-phase tool name lists and a presence summary for key developer tools.

How to run in the harness
- Open tests/workflow-harness.html
- Click:
  - “Run Multi-Branch Evaluation Test” to validate coexistence and isolation in evaluation.
  - “Run Deployment Exclusivity Test” to validate single-deployment behavior and last-man-wins.

Open questions to record during tests
- Is more than one branch allowed in deployment within the same context?
- Exact timing/conditions for Transports.SSE and StaticToken availability.
- Are Transports/StaticToken context-level or branch-specific artifacts?
- Admin-only downgrade rules and responses.

Change log for this doc
- v0.3: Prefer Bearer for branch SSE; document maintenance=400 behavior and harness adjustments.
- v0.2 (harness): Added testing harness section with config flow via FileMaker, enumerated the step-by-step capabilities and open questions to validate.
- v0.1 (initial draft): Added definitions, routing rules, auth matrix, and test plan; pending developer confirmation.
