📄 SPECIFICATION — FileMaker MCP Web Viewer Client

(with SSE, Dynamic Tool Discovery, Generic Tool Invocation, and Dual-Mode Operation)

⸻

Purpose

Create a robust Web Viewer-based MCP client for FileMaker that:
	•	Operates in two distinct modes: Server Management Mode and Tool Usage Mode
	•	Listens for tool calls from the MCP server via SSE
	•	Allows FileMaker to call any tool on the MCP server (including server admin and data tools)
	•	Discovers all tools dynamically
	•	Loads configuration dynamically from FileMaker on startup
	•	Supports robust error handling and reconnect logic

⸻

Operating Modes

**Server Management Mode**
	•	Activated when server has management tools like `retrieve_profile`, `update_profile`, etc.
	•	Full UI for interacting with and testing MCP server tools
	•	Tool discovery and testing interface
	•	Real-time tool call monitoring and debugging
	•	Manual tool invocation capabilities
	•	Status displays and error reporting

**Tool Usage Mode**
	•	Activated when server has application-specific tools (non-management)
	•	Minimal UI focused on debugging and status
	•	Primarily handles SSE tool calls from server
	•	Limited interactive capabilities
	•	Streamlined for production use

Mode detection is currently manual but can be automated by checking for presence of management tools like `retrieve_profile`.

⸻

High-Level Data Flow

Direction	Flow	Description
Inbound	MCP → Web Viewer (SSE) → FileMaker Script	Receives tool calls in real time and dispatches to FileMaker scripts.
Outbound	FileMaker Script → Web Viewer → MCP	Calls tools generically with arbitrary params and returns results.
Discovery	FileMaker Script → Web Viewer → MCP	Loads tool definitions dynamically for UI and agentic purposes.
Config	Web Viewer → FileMaker Script → Web Viewer	Client requests config from FileMaker; FileMaker returns as JSON.


⸻

Dynamic Configuration via FileMaker

On Web Viewer load:
	•	JS calls FM.PerformScript('RequestMCPClientConfig', '')
	•	FileMaker responds by calling initializeClient(json) in the Web Viewer, passing:

{
  "MCP_SERVER": "https://mcp.example.com",
  "AUTH_TOKEN": "Bearer xxxxx",
  "MODE": "management"
}


	•	The config shape is { "MCP_SERVER": string, "AUTH_TOKEN": string, "MODE": "management" | "usage" }
	•	MODE determines UI complexity and available features

⸻

JS Module — Main Structure

(All JS will be embedded in the Web Viewer using jsinFM.)

let MCP_SERVER = null;
let AUTH_TOKEN = null;
let sse = null;

// Called by FileMaker on page load
function initializeClient(configJson) {
  try {
    const config = JSON.parse(configJson);
    MCP_SERVER = config.MCP_SERVER;
    AUTH_TOKEN = config.AUTH_TOKEN || "";
    CLIENT_MODE = config.MODE || "usage";
    
    // Initialize UI based on mode
    initializeUI(CLIENT_MODE);
    
    connectSSE();
    refreshToolList();
  } catch (e) {
    fmCallScript("HandleMCP_Error", "Invalid config: " + e.message);
  }
}

// Initialize UI based on operating mode
function initializeUI(mode) {
  const container = document.getElementById('mcp-container');
  if (mode === 'management') {
    // Full UI with tool testing, status displays, manual invocation
    container.innerHTML = getManagementModeUI();
  } else {
    // Minimal UI for debugging and status only
    container.innerHTML = getUsageModeUI();
  }
}

// SSE connect/retry logic with exponential backoff
function connectSSE(retryMs = 5000) {
  if (!MCP_SERVER) {
    fmCallScript("HandleMCP_Error", "Missing MCP_SERVER in config.");
    return;
  }
  sse = new EventSource(`${MCP_SERVER}/mcp/sse`);
  sse.onopen = () => logToFileMaker("SSE connected");
  sse.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      fmCallScript("HandleMCP_ToolCall", JSON.stringify(data));
    } catch (e) {
      fmCallScript("HandleMCP_Error", "Invalid SSE message: " + e.message);
    }
  };
  sse.onerror = (err) => {
    logToFileMaker("SSE error, reconnecting...");
    sse.close();
    setTimeout(() => connectSSE(Math.min(retryMs * 2, 30000)), retryMs);
  };
}

// Dynamic tool discovery
function refreshToolList() {
  fetch(`${MCP_SERVER}/mcp/tools`, {
    headers: { Authorization: AUTH_TOKEN }
  })
    .then(res => {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    })
    .then(tools => fmCallScript("HandleMCP_ToolList", JSON.stringify(tools)))
    .catch(err => fmCallScript("HandleMCP_Error", err.message));
}

// Outbound tool call, triggered from FileMaker
function callToolFromFileMaker(jsonString) {
  let payload;
  try {
    payload = JSON.parse(jsonString);
  } catch (err) {
    fmCallScript("HandleMCP_Error", "Bad JSON: " + err.message);
    return;
  }
  fetch(`${MCP_SERVER}/mcp/invoke`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": AUTH_TOKEN
    },
    body: JSON.stringify(payload)
  })
    .then(res => {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    })
    .then(result => fmCallScript("HandleMCP_ToolResponse", JSON.stringify(result)))
    .catch(err => fmCallScript("HandleMCP_Error", err.message));
}

// FileMaker callback utility (supports both jsinFM and webkit)
function fmCallScript(scriptName, param) {
  if (window.FM && typeof window.FM.PerformScript === "function") {
    FM.PerformScript(scriptName, param);
  } else if (
    window.webkit &&
    window.webkit.messageHandlers &&
    window.webkit.messageHandlers[scriptName]
  ) {
    window.webkit.messageHandlers[scriptName].postMessage(param);
  } else {
    console.error("FileMaker script callback failed: " + scriptName);
  }
}
function logToFileMaker(msg) {
  fmCallScript("HandleMCP_Log", msg);
}

// Cold start: request config from FileMaker
window.onload = () => {
  fmCallScript("RequestMCPClientConfig", "");
};


⸻

FileMaker Script Contract

Script	Triggered by	Parameter	Purpose
RequestMCPClientConfig	window.onload	none	Return config as JSON, call JS initializeClient(json)
HandleMCP_ToolCall	SSE message	tool call JSON	Agentic dispatcher—handle or route tool call
HandleMCP_ToolList	Tool list received	array of tool objects	Store tool registry for UI/validation
HandleMCP_ToolResponse	Tool call result	result JSON	Resume workflow, display, or log
HandleMCP_Error	Any JS error	string (error message)	Error display/logging
HandleMCP_Log	Any JS log event	string (debug/log message)	Log JS-side events to FileMaker global or debug viewer

RequestMCPClientConfig Example:

Set Variable [ $config ; JSONSetElement ( "{}" ;
  [ "MCP_SERVER" ; Settings::MCP_Server_URL ; JSONString ] ;
  [ "AUTH_TOKEN" ; Settings::MCP_Server_Token ; JSONString ]
)]
Perform JavaScript in Web Viewer [
  Object Name: "wvMCP" ;
  Script: "initializeClient(" & Quote ( $config ) & ")"
]

HandleMCP_ToolCall Example:
	•	Receives:

{ "tool_name": "create_contacts_record", "input": { "FirstName": "Alice" }, "job_id": "abc123" }


	•	Your script must route and process based on tool_name and input.

HandleMCP_ToolResponse Example:
	•	Receives:

{ "tool_name": "create_contacts_record", "output": { ... }, "job_id": "abc123" }



⸻

Error and Edge-Case Handling
	•	Missing Config: JS reports error to FileMaker; Web Viewer remains idle.
	•	SSE Error: Will auto-retry with exponential backoff.
	•	HTTP Error on Tool Call/Discovery: JS passes HTTP status/error body to FileMaker for display/logging.
	•	Bad JSON (from FM or server): JS traps and reports as error.
	•	Web Viewer environment: fmCallScript supports both modern (FM.PerformScript) and legacy (window.webkit.messageHandlers) bridge methods for maximum compatibility.

⸻

Developer Handoff & UX
	•	HTML/JS lives in a global field, or is injected via jsinFM (as string).
	•	On cold start, Web Viewer always requests config from FileMaker.
	•	No hardcoded tool names, schemas, or server addresses. All behavior is dynamic, based on the server and settings in FileMaker.
	•	All calls are generic. Any valid tool and input defined on the MCP server can be discovered and called at runtime.

⸻

Optional Improvements
	•	Expand error payloads for more granular agentic debugging.
	•	Add UI log panel in Web Viewer (for live troubleshooting).
	•	Document expected JSON structures for all endpoints in a README.
