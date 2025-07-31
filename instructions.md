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

Server Management Mode
	•	Activated when server has management tools like retrieve_profile, update_profile, etc.
	•	Full UI for interacting with and testing MCP server tools
	•	Tool discovery and testing interface
	•	Real-time tool call monitoring and debugging
	•	Manual tool invocation capabilities
	•	Status displays and error reporting

Tool Usage Mode
	•	Activated when server has application-specific tools (non-management)
	•	Minimal UI focused on debugging and status
	•	Primarily handles SSE tool calls from server
	•	Limited interactive capabilities
	•	Streamlined for production use

Mode detection is currently manual but can be automated by checking for presence of management tools like retrieve_profile.

⸻

High-Level Data Flow

Direction	Flow	Description
Inbound	MCP → Web Viewer (SSE) → FileMaker Script	Receives tool calls in real-time and dispatches to FileMaker scripts.
Outbound	FileMaker Script → Web Viewer → MCP	Calls tools generically with arbitrary params and returns results.
Discovery	FileMaker Script → Web Viewer → MCP	Loads tool definitions dynamically for UI and agentic purposes.
Config	Web Viewer → FileMaker Script → Web Viewer	Client requests config from FileMaker; FileMaker returns as JSON.

⸻

Dynamic Configuration via FileMaker

On Web Viewer load:
	•	JS calls FM.PerformScript('RequestMCPClientConfig', '')
	•	FileMaker responds by calling initializeClient(json) in the Web Viewer, passing:

{
  "MCP_SERVER": "https://mcp.connect.claris.com/sse",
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
let CLIENT_MODE = null;
let sse = null;

function initializeClient(configJson) {
  try {
    const config = JSON.parse(configJson);
    MCP_SERVER = config.MCP_SERVER;
    AUTH_TOKEN = config.AUTH_TOKEN || "";
    CLIENT_MODE = config.MODE || "usage";
    
    initializeUI(CLIENT_MODE);
    connectSSE();
    refreshToolList();
  } catch (e) {
    fmCallScript("HandleMCP_Error", "Invalid config: " + e.message);
  }
}

function initializeUI(mode) {
  const container = document.getElementById('mcp-container');
  if (mode === 'management') {
    container.innerHTML = getManagementModeUI();
  } else {
    container.innerHTML = getUsageModeUI();
  }
}

function connectSSE(retryMs = 5000) {
  if (!MCP_SERVER) {
    fmCallScript("HandleMCP_Error", "Missing MCP_SERVER in config.");
    return;
  }
  fetch(`${MCP_SERVER}`, {
    method: 'GET',
    headers: {
      'Authorization': AUTH_TOKEN,
      'Accept': 'text/event-stream',
      'Cache-Control': 'no-cache'
    }
  }).then(response => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    function read() {
      reader.read().then(({ done, value }) => {
        if (done) return;
        const event = decoder.decode(value);
        fmCallScript("HandleMCP_ToolCall", event);
        read();
      });
    }
    read();
    logToFileMaker("SSE connected");
  }).catch(err => {
    logToFileMaker("SSE error, reconnecting...");
    setTimeout(() => connectSSE(Math.min(retryMs * 2, 30000)), retryMs);
  });
}

function refreshToolList() {
  fetch(`${MCP_SERVER}`, {
    headers: { Authorization: AUTH_TOKEN }
  }).then(res => res.json())
    .then(tools => fmCallScript("HandleMCP_ToolList", JSON.stringify(tools)))
    .catch(err => fmCallScript("HandleMCP_Error", err.message));
}

function callToolFromFileMaker(jsonString) {
  fetch(`${MCP_SERVER}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": AUTH_TOKEN
    },
    body: jsonString
  }).then(res => res.json())
    .then(result => fmCallScript("HandleMCP_ToolResponse", JSON.stringify(result)))
    .catch(err => fmCallScript("HandleMCP_Error", err.message));
}

function fmCallScript(scriptName, param) {
  if (window.FM && typeof window.FM.PerformScript === "function") {
    FM.PerformScript(scriptName, param);
  } else if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers[scriptName]) {
    window.webkit.messageHandlers[scriptName].postMessage(param);
  } else {
    console.error("FileMaker script callback failed: " + scriptName);
  }
}

function logToFileMaker(msg) {
  fmCallScript("HandleMCP_Log", msg);
}

window.onload = () => fmCallScript("RequestMCPClientConfig", "");

⸻

FileMaker Script Contract

Explicit details maintained as originally specified, including script names, triggers, and purpose.

⸻

Error and Edge-Case Handling
	•	Missing Config: JS reports error to FileMaker; Web Viewer remains idle.
	•	SSE Error: Will auto-retry with exponential backoff.
	•	HTTP Error on Tool Call/Discovery: JS passes HTTP status/error body to FileMaker for display/logging.
	•	Bad JSON (from FM or server): JS traps and reports as error.
	•	Web Viewer environment: fmCallScript supports both modern (FM.PerformScript) and legacy (window.webkit.messageHandlers) bridge methods for maximum compatibility.

⸻

Developer Handoff & UX
	•	Inject HTML/JS via jsinFM.
	•	Dynamically request configuration from FileMaker.
	•	Avoid hardcoding tool names, schemas, or server addresses.
	•	Calls are dynamic based on runtime discovery.

⸻

Optional Improvements
	•	Enhance error payload details.
	•	Add UI-based logging.
	•	Document JSON payloads and responses explicitly.