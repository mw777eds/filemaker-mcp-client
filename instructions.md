📄 SPECIFICATION — FileMaker MCP Web Viewer Client

(SSE, Dynamic Tool Discovery, Generic Tool Invocation, Dual-Mode Operation, and Context/Branch Management)

⸻

Project Status — Completed (Phase 1)
The current Web Viewer client implements:
- Initialization and configuration
  - initializeClient(json) accepts MCP_SERVER, AUTH_TOKEN, AUTH_TYPE ('Bearer' | 'Static', defaults to Bearer), and PHASE ('implementation' | 'evaluation' | 'deployment' | 'maintenance', defaults to 'evaluation'). If CTX_ID is provided or selected later, the client fetches Context details and updates the Phase indicator to match the context.
  - Stores FileMaker connection hints (SERVER, USERNAME, PASSWORD, DATABASE) in window.FM_CONFIG for UX auto-fill.
- SSE connection with Authorization
  - Uses fetch streaming with Accept: text/event-stream to connect to MCP_SERVER (which should point to the SSE endpoint).
  - Parses data: lines, extracts sessionId from .../messages?sessionId=..., and handles JSON-RPC tool responses.
  - Keep-alive pings via POST /messages with method "ping"; exponential backoff reconnection on errors.
- Tool discovery and merge
  - Sends JSON-RPC tools/list to get enabled tools.
  - Calls get_connection_based_tools to fetch the complete list (including disabled) with IDs, then merges both.
  - Separates developer tools from connection tools and renders categories in the left pane.
- Tool inspector and execution
  - Generates dynamic forms from inputSchema; executes tools via JSON-RPC tools/call.
  - Renders results with collapsible JSON, provides a tabbed view for get_connection_based_tools, and a preflight connection builder.
  - Supports update_connection_based_tool via inline editors, right-click enable/disable, and FM-driven updates.
- FileMaker integration
  - fmCallScript bridges to FileMaker via PerformScript/PerformScriptWithOption and webkit messageHandlers.
  - receiveFMToolsData() updates and displays FileMaker tool metadata to assist editing.
- UX and resilience
  - Activity log with collapsible entries, toast notifications, copy-to-clipboard, draggable gutters, search/filter across lists.
  - Robust error handling, timeouts for FM script callbacks, and reconnection logic.

⸻

New — Phase 2: Context & Branches Management (Planned)
Goal
Add first-class UI and REST integration for Context and Branch management per claris-mcp-0.5.0.yaml, alongside the existing Tools workflow.

Endpoints to use
- Context
  - GET /ctx — List contexts
  - GET /ctx/{ctxId} — Get context details
  - (Optional) GET /org/{orgId}/ctx/{ctxId}/sse — Context SSE
- Branches
  - GET /ctx/{ctxId}/branch — List branches
  - POST /ctx/{ctxId}/branch — Create branch
  - PATCH /ctx/{ctxId}/branch/{branchId} — Update branch (Phase: implementation | evaluation | deployment | maintenance)
  - DELETE /ctx/{ctxId}/branch/{branchId} — Remove branch
  - GET /org/{orgId}/ctx/{ctxId}/branch/{branchId}/sse — Branch SSE stream

How it fits the current UI
- Left panel: new "Context & Branches" category above "Available Tools"
  - Header controls: Select Context, Refresh Branches, Create Branch
  - Branch List: rows show Name/ID, Phase, and timestamps; actions:
    - Watch Events (opens SSE viewer in the inspector)
    - Change Phase (dropdown -> PATCH)
    - Delete (confirm -> DELETE)
- Middle panel (Inspector): when a branch is selected
  - Summary: ID, Name, Phase, created/updated
  - Controls: Phase dropdown (PATCH), Watch Events toggle (SSE stream)
  - Events sub-log: renders SSE lines using existing JSON viewer/log styles
- Right panel (Activity Log): continues to capture all REST/SSE actions
- Status bar: optionally shows Context: {ctxId} and Org: {orgId}
- Dialog pattern: Use card windows (in-UI modal cards) for prompts and confirmations; do not use browser dialogs (alert/confirm/prompt).

Configuration and state
- initializeClient accepts optional ORG_ID and CTX_ID; if absent, the UI offers "Select Context" (powered by GET /ctx).
- Phase is constrained to one of: implementation, evaluation, deployment, maintenance. When a CTX_ID is set, the client reads the Context details (GET /ctx/{ctxId}) and updates the Phase indicator accordingly. The config PHASE acts only as an initial placeholder.
- Compute REST base as MCP_BASE = MCP_SERVER.replace('/sse', '') for non-SSE requests, reusing the existing auth header logic.

Error handling
- Surface HTTP status and response bodies in the Activity Log and toasts.
- Cancel branch SSE streams on navigation/disconnect; auto-retry is user-initiated to avoid runaway streams.

Out of scope for this phase
- REST-based Tool CRUD endpoints (GET/PATCH/DELETE /ctx/{ctxId}/tool[/...]) remain unused because the app uses JSON-RPC tools/call.
- DELETE /ctx/{ctxId} (Context deletion).
- Context SSE (org/ctx/{ctxId}/sse) is optional and can follow the same mechanism as Branch SSE.

⸻

Purpose

Create a robust Web Viewer-based MCP client for FileMaker that:
- Operates in two distinct modes: Server Management Mode and Tool Usage Mode
- Listens for tool calls from the MCP server via SSE
- Allows FileMaker to call any tool on the MCP server (including server admin and data tools)
- Discovers all tools dynamically
- Loads configuration dynamically from FileMaker on startup
- Supports robust error handling and reconnect logic
- Manages Contexts and Branches via MCP REST endpoints (Phase 2)

⸻

Operating Modes

Server Management Mode
- Activated when server exposes management tools (e.g., retrieve_profile, update_persona, etc.)
- Full UI for interacting with and testing MCP server tools
- Tool discovery and testing interface
- Real-time tool call monitoring and debugging
- Manual tool invocation capabilities
- Status displays and error reporting

Tool Usage Mode
- Activated when server has application-specific tools (non-management)
- Minimal UI focused on debugging and status
- Primarily handles SSE tool calls from server
- Limited interactive capabilities
- Streamlined for production use

Mode detection can be automated by checking for presence of management tools like retrieve_profile.

⸻

High-Level Data Flow

Direction	Flow	Description
Inbound	MCP → Web Viewer (SSE) → FileMaker Script	Receives tool calls in real-time and dispatches to FileMaker scripts.
Outbound	FileMaker Script → Web Viewer → MCP	Calls tools generically with arbitrary params and returns results.
Discovery	FileMaker Script → Web Viewer → MCP	Loads tool definitions dynamically for UI and agentic purposes.
Config	Web Viewer → FileMaker Script → Web Viewer	Client requests config from FileMaker; FileMaker returns as JSON.
Context/Branches	Web Viewer → MCP (REST)	UI-managed Context and Branch operations (list/create/update/delete, SSE).

⸻

Dynamic Configuration via FileMaker

On Web Viewer load:
- FileMaker calls initializeClient(json) in the Web Viewer, passing a JSON like:

{
  "MCP_SERVER": "https://mcp.connect.claris.com/sse",
  "AUTH_TOKEN": "xxxxx",
  "AUTH_TYPE": "Bearer",
  "PHASE": "evaluation",
  "ORG_ID": "01",
  "CTX_ID": "",
  "SERVER": "https://filemaker.example.com",
  "USERNAME": "fm-user",
  "PASSWORD": "••••••••",
  "DATABASE": "MyApp"
}

- Config shape:
  - MCP_SERVER: string (SSE endpoint URL; e.g., .../sse)
  - AUTH_TOKEN: string (raw token, without "Bearer " prefix)
  - AUTH_TYPE: "Bearer" | "Static" (default "Bearer")
  - PHASE: "implementation" | "evaluation" | "deployment" | "maintenance"
  - ORG_ID, CTX_ID: optional; used by Context/Branches UI
  - SERVER, USERNAME, PASSWORD, DATABASE: optional; used to prefill FileMaker-specific tool forms
- The client:
  - Connects to MCP_SERVER via SSE with Authorization header.
  - Derives REST base as MCP_SERVER.replace('/sse','') for POST /messages and REST endpoints.

⸻

JS Module — Main Structure (Overview)

- initializeClient: sets globals, renders UI, connects SSE, and triggers tool discovery.
- connectSSE: fetch streaming with Authorization, session tracking, keep-alives, backoff reconnection.
- discoverTools: JSON-RPC tools/list, then get_connection_based_tools, merged for full fidelity including IDs/Enabled flags.
- callTool/tools/call: generic tool invocation (visible and silent modes), response routing, and inspector rendering.
- UI: three-panel layout (Tools/Inspector/Activity Log), search/filter, JSON viewer with copy, draggable gutters, toasts.
- FileMaker bridge: fmCallScript and receiveFMToolsData for bidirectional coordination.

⸻

FileMaker Script Contract

- The Web Viewer can request configuration and report logs/errors back to FileMaker.
- Script names used by the bridge are stable (e.g., RequestMCPClientConfig, HandleMCP_ToolList, HandleMCP_ToolResponse, HandleMCP_Error, HandleMCP_Log, GetFMTools).
- The JS layer supports both PerformScript/PerformScriptWithOption and webkit messageHandlers.

⸻

Error and Edge-Case Handling
- Missing Config: JS reports error to FileMaker; Web Viewer remains idle.
- SSE Error: Will auto-retry with exponential backoff and bounded attempts; keep-alives reduce idle disconnects.
- HTTP Error on Tool Call/Discovery: JS logs HTTP status and body; toasts inform the user.
- Bad JSON (from FM or server): JS traps and reports as error with helpful messages for JSON fields.
- Web Viewer environment: fmCallScript supports modern and legacy bridges for maximum compatibility.

⸻

Developer Handoff & UX
- Inject HTML/JS via jsinFM.
- Dynamically request configuration from FileMaker.
- Avoid hardcoding tool names, schemas, or server addresses.
- Calls are dynamic based on runtime discovery.
- Context & Branches UI reuses existing components (log, JSON viewer, inspector patterns) for consistency.
- Use card windows for dialogs, confirmations, and inputs (modal card UI using .modal-overlay/.modal-card). Do not use native JS dialogs (alert/confirm/prompt).

⸻

Testing Harness (Stand-alone)
- Goal: Verify end-to-end workflow and server behavior cleanly before redesigning the main UI.
- Location: tests/workflow-harness.html (+ tests/workflow-harness.js)
- How configuration is provided:
  - Preferred: FileMaker script calls window.setHarnessConfig(json) with MCP_SERVER (/sse URL), AUTH_TOKEN (Bearer), ORG_ID, CTX_ID (optional). We persist to localStorage to avoid re-entry.
  - Alternative: Manually paste JSON into the “Set Config” dialog in the harness page.
- Automation modes:
  - Run Full Workflow:
    - Connect global SSE with Bearer and capture sessionId
    - If no CTX_ID: select a context (prefers implementation → evaluation → deployment)
    - Transition context forward via transition_context to deployment
    - Create a branch (requires deployment), promote to evaluation
    - Read Transports.SSE and StaticToken; open branch SSE with Static and send tools/list
    - Optional probe: create a second branch and attempt deployment to learn multi-deploy behavior
  - Run Ground-Up:
    - Purge all existing contexts that have an ID (skips the placeholder with no ID)
    - tools/call preflight_connection using FM-provided Domain/Username/Password
    - Choose a database (prefers Empowered_Agents_MCP) and a script (defaults to GetLayouts) from preflight data
    - tools/call add_connection with the chosen database and script so the new context has at least one tool
    - Select the new context, transition to deployment, create a branch, promote to evaluation
    - Read Transports.SSE and StaticToken; connect branch SSE (Static) and send tools/list
    - Demote the branch to an editable state (maintenance), update one tool (e.g., Title) via update_connection_based_tool, re-promote through phases
  - Run Multi-Branch Evaluation Test:
    - Creates Branch A, moves to evaluation; creates Branch B, moves to evaluation
    - Connects SSE for both branches using Bearer and captures distinct sessionIds
    - Sends tools/list and different tools to each branch; validates isolation (no cross-talk)
  - Run Deployment Exclusivity Test:
    - Ensures context is in deployment; creates Branch A and Branch B
    - Deploys A, records deployed set; deploys B, records deployed set again
    - Asserts only one branch is in deployment at a time and that the second deploy replaces the first (“last man wins”)
  - Run Tools by Phase Survey:
    - Records tools/list from the Global session (context in deployment), from a Branch in evaluation, and from the same Branch after promotion to deployment.
    - Outputs per-phase tool name lists and a summary indicating presence of get_connection_based_tools, update_connection_based_tool, get_connections, and add_connection.
- Why: This gathers concrete evidence about multiple deployments per context, transport/token timing, lifecycle constraints, and end-to-end tool editability to inform a clean, minimal UI/UX. The harness uses Bearer for branch SSE (Static is not used in developer workflow). It avoids context-level SSE after promotion, computes the branch SSE path from Org/Context/Branch when needed, and never returns to base /sse during branch-scoped operations.

⸻

UI/UX vNext (Draft)

Principles
- Reduce clutter with progressive disclosure; show only what’s relevant at each step.
- Separate “Workspace setup” (Context) from “Iteration” (Branches), and keep “Sessions” visible but unobtrusive.
- Make auth/session routing explicit (Global vs Branch), but default to safe choices.

High-level layout (three panes)
- Left: Navigator
  - Contexts
    - Select Context (opens a card selector)
    - Context status pill: implementation | evaluation | deployment | maintenance
    - Actions (when allowed):
      - Promote (transition_context → evaluation → deployment) [admin-only downgrade hidden or clearly labeled]
      - Delete Context (disabled if not allowed)
  - Branches (for selected Context)
    - Create Branch (enabled only when Context is in deployment; otherwise shows “Deploy to enable” card)
    - List grouped by Phase lanes: Implementation (max 1), Evaluation, Deployment, Maintenance
    - Each branch item: ID (short), Phase, Created/Updated; quick actions:
      - Open in Inspector
      - Change Phase (inline dropdown → PATCH)
      - Delete (confirm)
- Middle: Inspector
  - When a Context is selected
    - Summary: ID, Phase, created/updated
    - Transports: show Transports.SSE (org/ctx path) with copy; show note that Global /sse starts a fresh default context
    - Static token (masked) with copy (if present)
    - “Sessions” card:
      - Global: status (Connected/Disconnected), sessionId (copy), Reconnect/Disconnect
      - Branch: status, sessionId, Connect/Disconnect
      - Active route indicator (which session tool calls will use)
  - When a Branch is selected
    - Summary: ID, Phase, timestamps
    - Phase control: dropdown + Save (PATCH)
    - “Connect Branch Session”:
      - Connect (Bearer) button; shows sessionId and a basic stream viewer (last N events)
      - tools/list (Bearer) test button to validate route
    - Tool routing toggle:
      - “Route tool calls to” Global or Branch (only if connected)
- Right: Activity
  - Structured log with filters (HTTP, SSE, Tools, Errors)
  - Copy/export; collapsible entries

Flows (what appears when)
- Fresh start
  - Show “Select Context” and a primary CTA: “Create/Configure a Context” (opens a guided card: preflight → add_connection with prefill from FM → confirm tools)
- Promote Context
  - In Context Inspector, show a “Promote to evaluation” button; after promotion, show “Promote to deployment”.
  - When promoted to deployment, guide to “Create a Branch” (button enabled).
- Create & iterate on Branch
  - After creation, branch appears in Implementation; show “Promote to evaluation” in Inspector.
  - Once in Evaluation: show “Connect Branch Session (Bearer)” and “tools/list (check)”.
  - Optional: promote branch to Deployment; add a “mark as live” badge and (if the platform is single-deployment) show a note if another deployment exists.
- Maintenance
  - Since PATCH → maintenance currently returns 400, disable this phase in UI with tooltip “Not implemented by server” (until server support is confirmed).
  - Keep placeholder for future: demote to maintenance, edit tools (Title/Description/Schema), then re-promote.

Tool execution UX
- Tools list retains current searchable categories; Inspector shows dynamic forms.
- When a Branch session is active and routing toggle = Branch, POST /messages uses Bearer and the branch sessionId.
- If no Branch session or routing toggle = Global, route via Global sessionId.

Modals (card windows)
- Context selector: searchable dropdown of IDs; hides blank/invalid IDs; shows phase.
- “Deploy Context Required” when creating a branch from a non-deployed context.
- “Confirm delete” cards for contexts/branches.

Empty/blocked states
- “Create Branch” disabled with hint if Context not in deployment.
- Maintenance controls hidden or disabled with tooltip.

Technical notes
- Auth: Prefer Bearer for branch SSE in-app.
- Sessions: Do not reconnect to base /sse after promotion for branch flows; keep Global session open only for tools/call and management.
- Error surfacing: Show HTTP status + response body in Activity; include path and auth mode used.

⸻

LLM Build Specification — Pages & Workflow

Pages to generate
1) Overview Matrix (Row‑per‑Context)
- Columns: Implementation, Evaluation, Maintenance (disabled/badged), Deployment.
- Each row represents a single Context. Within the row:
  - Context line: shows the context’s current phase.
  - Branch line (optional): if a branch exists, render a second line that shows the branch’s current phase and its merge path toward Deployment. Lines never overflow into other rows.
- Action buttons appear in the column that represents the target phase:
  - Implementation column: Create Branch (only when the context is in Deployment; otherwise show a “Deploy first” hint).
  - Evaluation column: Promote to Evaluation (for the selected branch or context where applicable).
  - Maintenance column: Promote to Maintenance (disabled/badged until server support).
  - Deployment column:
    - Merge to Deployment when a branch exists and is not yet deployed.
    - Move to Deployment when no branches exist and the context is in Implementation or Evaluation.
- The screenshot example showed a context duplicated across rows; this design keeps each context self‑contained in a single row with at most two lines (Context + Branch).
- Row actions: Details (opens Context Drawer)

2) Context Drawer (Slide-in panel)
- Tabs: Summary, Connections & Tools, Sessions
- Summary: ID, Phase pill, created/updated, Transports.SSE (copy), Static token masked (reference only)
- Actions: Promote to next phase (forward-only), Delete Context (if allowed)
- Connections & Tools:
  - List connections and tools, search/filter
  - Add Connection button launches a wizard (preflight → pick Database → pick Scripts/Tables → confirm)
- Sessions:
  - Global session (Bearer): Connected/Disconnected state, sessionId (copy)
  - Route toggle: Global vs Branch (Branch appears once connected in Branch Inspector)

3) Branch Inspector (Drawer or Modal)
- Summary: Branch ID, Phase, created/updated
- Phase control:
  - Dropdown → Save (PATCH) between Implementation and Evaluation
  - Deployment: once set, branch is immutable; show disabled control with “Merged/immutable” note
  - Maintenance: disabled with tooltip “Not implemented by server”
- Session (Branch):
  - Connect (Bearer) button; display branch sessionId when connected
  - Test button: send tools/list (Bearer) and display live SSE results
- Merge section:
  - “Merge to Deployment” button (available from Evaluation)
  - Confirmation: “Replacing active deployment for this context” with checkbox acknowledgement

4) New Context Wizard (Modal)
- Step 1: Preflight (Domain/User/Password prefilled from FileMaker)
- Step 2: Pick Database, pick Scripts and/or Tables
- Step 3: Review and Create Connection
- After completion: CTA to “Promote to evaluation” and “Open Context Details”

5) Activity Card (Floating)
- Hidden by default; opens via “Activity” button (fab).
- Filter chips: HTTP, SSE, Tools, Errors; Copy/Export log.

Flow logic (enforce platform rules)
- Context:
  - Create → Implementation
  - Promote forward only: Implementation → Evaluation → Deployment
  - Branching allowed only when Context is in Deployment
- Branch:
  - Create → Implementation
  - Move freely between Implementation and Evaluation (PATCH)
  - Merge to Deployment (PATCH → Deployment) makes branch immutable; do not allow further changes to that branch
  - Maintenance is disabled (until server support exists)
- Sessions:
  - Use Bearer for Global and Branch SSE in-app
  - Do not return to base /sse after context promotion for branch flows; use branch SSE

Tooling per phase (minimum)
- Implementation:
  - Preflight, Add Connection, Get Connections, Get Tools, Update Connection-Based Tool
- Evaluation:
  - Connect Branch SSE (Bearer), Test with tools/list, Update Tool (if needed), Prepare to Merge
- Deployment:
  - Merge confirmation; show “Active” badge; branch becomes immutable
- Maintenance:
  - Disabled in UI; placeholder label “Not implemented by server”

Deliverables
- Page templates (HTML/CSS/JS) for each of the five pages above
- A small router or state manager to switch between Overview, Context Drawer, Branch Inspector, and Wizard
- Utility to render JSON (collapsible), toasts, and the Activity card

⸻

Phase 3: Enhanced Debugging and Call Pattern Analysis

Goal
Implement comprehensive text-based logging to identify redundant API calls, inconsistent refresh patterns, and performance bottlenecks in the MCP client.

Current Issues Identified
- Too many redundant calls during tool discovery and refresh cycles
- Inconsistent UI refresh behavior (tools not appearing/disappearing correctly)
- Race conditions between global and drawer-scoped tool loading
- Unclear call chains and state change triggers
- Performance issues from excessive network requests

Enhanced Logging System Components

1. Multi-Level Logging Infrastructure
- Log levels: DEBUG, INFO, WARN, ERROR with configurable filtering
- Categories: SSE, API, TOOLS, DRAWER, OVERVIEW, PHASE, DND for organized tracking
- Persistent log buffer (1000 entries) with overflow management
- Real-time console output + UI log display
- Stack trace capture for call origin tracking

2. Network Call Interception
- Wrap all fetch() calls with detailed request/response logging
- Track call duration, status codes, and error conditions
- Assign unique call IDs for correlation across async operations
- Log request headers, body content, and response data
- Identify duplicate/redundant API calls automatically

3. Function Call Tracking
- Instrument key functions (discoverTools, processToolsResponse, renderApp, etc.)
- Track call chains and nested function invocations
- Measure execution time and performance bottlenecks
- Log function arguments and return values
- Detect rapid-fire or recursive calling patterns

4. State Change Monitoring
- Log all CLIENT_PHASE transitions with source attribution
- Track CTX_ID changes and context selection events
- Monitor drawerSession lifecycle and tool list updates
- Log UI refresh triggers and their outcomes
- Track drag-and-drop state changes and phase transitions

5. Tool Discovery Analysis
- Detailed logging of tools/list vs get_connection_based_tools flows
- Track merge operations between basic and complete tool datasets
- Monitor __completeToolsLoaded and __completeInFlight flags
- Log tool enable/disable operations and their propagation
- Identify when tools appear/disappear unexpectedly

6. Export and Analysis Tools
- Export logs as downloadable text files with timestamps
- Analyze call patterns to identify redundant operations
- Generate reports on API call frequency and timing
- Detect performance bottlenecks and slow operations
- Provide call chain visualization for debugging

Implementation Plan
- Phase 3.1: Enhanced logging infrastructure and network interception
- Phase 3.2: Function call tracking and state change monitoring  
- Phase 3.3: Tool discovery analysis and UI refresh debugging
- Phase 3.4: Export tools and automated pattern analysis
- Phase 3.5: Performance optimization based on findings

UI Integration
- Add logging controls to drawer header (log level, export, analyze, clear)
- Real-time log filtering by category and level
- Expandable log entries with full context data
- Performance metrics dashboard
- Call pattern visualization

Expected Outcomes
- Identify and eliminate redundant API calls
- Fix inconsistent tool refresh behavior
- Optimize tool discovery and loading performance
- Improve state synchronization between global and drawer contexts
- Provide actionable debugging data for future development

⸻

Optional Improvements
- Enhance error payload details (include correlation IDs, timings).
- Expand UI-based logging (filters, export).
- Document JSON payloads and responses explicitly with sample schemas.
- Persist selected Context/Branch across sessions (e.g., via FileMaker or localStorage).
- Add Context deletion and optional Context SSE viewer.
- Provide REST-based Tool CRUD as an advanced alternative to JSON-RPC when appropriate.

⸻

Update — Phase 3.2/3.3 Implemented Additions

- OVERVIEW and DND logging
  - Overview: logs render start and completion with row counts (category: OVERVIEW).
  - DND: drag-and-drop events are now routed through enhancedLog when DEBUG_DND is enabled (category: DND). DND stands for Drag and Drop.

- CTX_ID change monitoring
  - Logs CTX_ID transitions with previous/next values and source: modal (manual selection), auto-select (list/details), and drawer activation.

- Drawer session lifecycle
  - Logs when a context-scoped drawer SSE session opens/closes, including time to sessionId (ms) and SSE URL.

- Tool invocation round-trip timing
  - For each tools/call, logs elapsedMs between POST acceptance and SSE result arrival.

- Tool set diffs
  - When tool datasets update, logs added/removed tool names and Enabled state flips to diagnose “tools disappear/reappear” issues.

- Analysis enhancements
  - analyzeCallPatterns now reports per-category counts, top slow functions, and top slow endpoints (average and max durations), in addition to duplicates and rapid-fire sequences.

Next Steps (Phase 3.4+)

- Log response sizes (bytes) and short previews for non-SSE JSON responses.
- Real-time duplicate-burst warnings (GETs to the same key within a short window).
- Call chain visualization (parent/child) in analysis output.
- UI metrics chip/panel to surface analysis summary and slow hotspots within the app.

⸻

Update — Phase 3.4 Drawer Tool Execution Routing

- Problem addressed
  - Running get_connection_based_tools from the Tools Drawer could return an empty array even when REST /ctx/{ctxId}/tool shows the correct tools. Root cause: tool execution inside the drawer was routed through the global (Bearer) session instead of the drawer’s context-scoped (Static) session, causing mismatched auth/session context.

- Change
  - When a tool form is rendered inside the drawer, submissions are routed through the drawer session (Static token) via callDrawerTool. If no drawer session exists, execution falls back to the global route.
  - This ensures get_connection_based_tools and other drawer-executed tools reflect the context/branch accurately after phase changes (implementation ↔ evaluation).

- Developer notes
  - generateToolForm remains shared; showToolInDrawer now overrides the form submit handler to call executeToolInDrawer, which mirrors executeTool’s schema-aware parameter parsing but posts via drawer SSE.
  - displayToolResult is reused; drawer RPC resolves with the SSE JSON-RPC envelope and renders identically.

- Expected outcomes
  - No more empty results from get_connection_based_tools when invoked from the drawer for a branch/context that clearly has tools.
  - REST parity: drawer-executed tools now align with /ctx/{ctxId}/tool responses for that context.

⸻

Update — Critical Auth Routing Policy (Prominent)

- Policy
  - Always use the Bearer token (global session) for:
    - All tools in implementation, evaluation, and maintenance phases.
    - All developer tools (e.g., tools/list, get_connection_based_tools, update_connection_based_tool) in any phase.
    - REST endpoints (/ctx, /branch, /tool).
  - Use the Static token only when BOTH conditions are true:
    - The context is in deployment phase, AND
    - You are executing a connection tool (non-developer, e.g., table/script-backed tool) that should run in the deployed context.

- Client behavior changes
  - The Tools Drawer no longer opens a Static drawer session for non-deployment contexts; it uses the global Bearer session and dataset.
  - Drawer tool execution routes:
    - Deployment + connection tool → Static (drawer) session.
    - Otherwise → Bearer (global) session.
  - discoverToolsInDrawer now only runs for deployment (Static); non-deployment discovery continues via global Bearer.

- Testing checklist
  1) Implementation/Evaluation:
     - Open drawer, run get_connection_based_tools (should use Bearer).
     - Confirm connection tools appear (global merged list) and can be edited via update_connection_based_tool (Bearer).
     - If get_connection_based_tools returns 0 in Global SSE, the UI will fall back to REST /ctx/{ctxId}/tool and merge results to populate connection tools.
  2) Deployment:
     - Open drawer, verify developer tools are hidden and REST /ctx/{ctxId}/tool matches displayed list.
     - Execute a connection tool: verify POST /messages uses Authorization: Static and drawer sessionId.
     - Execute a developer tool (if surfaced intentionally): verify it uses Bearer (global).
  3) Negative:
     - Ensure no Static SSE is established in non-deployment phases.
     - Verify no drawer tool execution uses Static outside deployment.

⸻

Update — Phase 3.5 Non‑Deployment Tool Fallback

- Problem observed
  - In some environments, Global SSE (Bearer) tools/list returns enabled tools, but get_connection_based_tools returns an empty array (0), while REST /ctx/{ctxId}/tool and Branch SSE (Bearer/Static) show connection tools.

- Change
  - For Implementation/Evaluation/Maintenance drawers, after loading the Global dataset, if there are zero connection tools, the client fetches REST /ctx/{ctxId}/tool and merges that result into the drawer dataset (using mergeToolLists). This ensures connection tools are visible even when the Global complete set is empty.

- Rationale
  - Aligns the UI with what the server exposes via REST and branch-scoped sessions, avoiding empty tool panes in non-deployment phases when Global complete discovery is inconsistent.

- Verification
  - With a context in Implementation/Evaluation:
    - Global tools/list shows N tools; get_connection_based_tools returns 0.
    - Opening the drawer now shows the connection tools (merged from REST), matching REST /ctx/{ctxId}/tool counts.

- Why this matters
  - Prevents session/auth mismatches that caused empty results or “invalid token” errors.
  - Aligns execution context strictly with server rules: Static is a deployment-only transport for deployed connection tools; Bearer remains the default everywhere else.

⸻

Update — Phase Policy Module (Introduced)

Goal
Centralize phase and tool visibility rules to eliminate duplication and regressions.

New module
- File: src/policy/phasePolicy.js
- Exports:
  - DEV_TOOLS: string[] — canonical developer tool names:
    - add_connection, create_static_token, get_connection_based_tools, get_connections, get_context_details, get_user_profile, get_user_teams, list_hubs, preflight_connection, refresh_connection, remove_connection, remove_static_token, transition_context, update_connection_based_tool, update_context_team, update_persona
  - normalizePhase(p): string — lowercases and validates phase tokens.
  - effectivePhase(override, client): string — returns drawer override if set; else client phase; defaults to evaluation.
  - isDevTool(name): boolean — membership check in DEV_TOOLS.
  - isConnectionTool(name): boolean — inverse of isDevTool.
  - devToolAllowlistForPhase(phase): string[] — visibility policy:
    - implementation → all DEV_TOOLS
    - evaluation → ['transition_context'] only
    - deployment/maintenance → []
  - shouldShowDevTool(name, phase): boolean — name ∈ allowlist(phase)

How to use (examples)
- In drawer rendering (src/index.js), instead of ad-hoc checks:
  - import { effectivePhase, isDevTool, shouldShowDevTool } from './policy/phasePolicy.js'
  - const phase = effectivePhase(window.__drawerPhaseOverride, CLIENT_PHASE)
  - const devTools = all.filter(t => isDevTool(t.name||t.Name) && shouldShowDevTool(t.name||t.Name, phase))
  - const connTools = all.filter(t => !isDevTool(t.name||t.Name))
- Keep the existing DEVELOPER_TOOL_NAMES alias temporarily:
  - const DEVELOPER_TOOL_NAMES = POLICY_DEV_TOOLS.slice();
  - Migrate call sites gradually to policy helpers to avoid drift.

Why this change
- We previously sprinkled phase/visibility logic across multiple functions, causing frequent regressions (e.g., dev tools hidden incorrectly when opening a branch in implementation).
- Having a single source of truth prevents logic divergence and makes future changes safe and explicit.

Follow‑up tasks for the next iteration
- Replace remaining DEVELOPER_TOOL_NAMES checks with isDevTool/shouldShowDevTool.
- Move logging to src/logger.js (enhancedLog, trackCall/endCall, export/analyze).
- Move API helpers to src/net/api.js (MCP_BASE, apiFetch, fetch wrapper).
- Consider a state holder (src/state.js) for shared configuration and session fields to reduce global leakage.

