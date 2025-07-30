// MCP Client Global Variables
let MCP_SERVER = null;
let AUTH_TOKEN = null;
let CLIENT_MODE = null;
let sse = null;
let availableTools = [];

// Called by FileMaker on page load
window.initializeClient = function(configJson) {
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
};

// Initialize UI based on operating mode
function initializeUI(mode) {
  const contentArea = document.getElementById('content-area');
  const modeIndicator = document.getElementById('mode-indicator');
  
  modeIndicator.textContent = `Mode: ${mode}`;
  
  if (mode === 'management') {
    contentArea.innerHTML = getManagementModeUI();
    setupManagementModeHandlers();
  } else {
    contentArea.innerHTML = getUsageModeUI();
  }
}

// Get Management Mode UI HTML
function getManagementModeUI() {
  return `
    <div class="management-panel">
      <div class="tools-section">
        <h3>Available Tools</h3>
        <div id="tools-list" class="tools-list">
          <div class="loading">Loading tools...</div>
        </div>
      </div>
      
      <div class="test-section">
        <h3>Test Tool</h3>
        <select id="tool-selector">
          <option value="">Select a tool...</option>
        </select>
        <textarea id="tool-input" placeholder="Enter JSON parameters"></textarea>
        <button id="test-tool-btn">Test Tool</button>
      </div>
      
      <div class="log-section">
        <h3>Activity Log</h3>
        <div id="activity-log" class="log-container"></div>
        <button id="clear-log-btn">Clear Log</button>
      </div>
    </div>
  `;
}

// Get Usage Mode UI HTML
function getUsageModeUI() {
  return `
    <div class="usage-panel">
      <div class="status-section">
        <h3>Connection Status</h3>
        <div id="connection-details" class="status-details">
          <div>Server: <span id="server-url">Not connected</span></div>
          <div>Tools: <span id="tool-count">0</span></div>
        </div>
      </div>
      
      <div class="debug-section">
        <h3>Debug Log</h3>
        <div id="debug-log" class="log-container"></div>
        <button id="clear-debug-btn">Clear</button>
      </div>
    </div>
  `;
}

// Setup event handlers for management mode
function setupManagementModeHandlers() {
  const testBtn = document.getElementById('test-tool-btn');
  const clearLogBtn = document.getElementById('clear-log-btn');
  
  if (testBtn) {
    testBtn.addEventListener('click', testSelectedTool);
  }
  
  if (clearLogBtn) {
    clearLogBtn.addEventListener('click', clearActivityLog);
  }
}

// SSE connect/retry logic with exponential backoff
function connectSSE(retryMs = 5000) {
  if (!MCP_SERVER) {
    fmCallScript("HandleMCP_Error", "Missing MCP_SERVER in config.");
    return;
  }
  
  updateConnectionStatus("Connecting...");
  
  sse = new EventSource(`${MCP_SERVER}/mcp/sse`);
  
  sse.onopen = () => {
    logToFileMaker("SSE connected");
    updateConnectionStatus("Connected");
  };
  
  sse.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      logActivity("Received tool call", data);
      fmCallScript("HandleMCP_ToolCall", JSON.stringify(data));
    } catch (e) {
      fmCallScript("HandleMCP_Error", "Invalid SSE message: " + e.message);
    }
  };
  
  sse.onerror = (err) => {
    logToFileMaker("SSE error, reconnecting...");
    updateConnectionStatus("Reconnecting...");
    sse.close();
    setTimeout(() => connectSSE(Math.min(retryMs * 2, 30000)), retryMs);
  };
}

// Dynamic tool discovery
function refreshToolList() {
  if (!MCP_SERVER) return;
  
  fetch(`${MCP_SERVER}/mcp/tools`, {
    headers: { Authorization: AUTH_TOKEN }
  })
    .then(res => {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    })
    .then(tools => {
      availableTools = tools;
      updateToolsDisplay(tools);
      updateToolCount(tools.length);
      fmCallScript("HandleMCP_ToolList", JSON.stringify(tools));
    })
    .catch(err => fmCallScript("HandleMCP_Error", err.message));
}

// Outbound tool call, triggered from FileMaker
window.callToolFromFileMaker = function(jsonString) {
  let payload;
  try {
    payload = JSON.parse(jsonString);
  } catch (err) {
    fmCallScript("HandleMCP_Error", "Bad JSON: " + err.message);
    return;
  }
  
  logActivity("Calling tool", payload);
  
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
    .then(result => {
      logActivity("Tool response", result);
      fmCallScript("HandleMCP_ToolResponse", JSON.stringify(result));
    })
    .catch(err => fmCallScript("HandleMCP_Error", err.message));
};

// Test selected tool (management mode only)
function testSelectedTool() {
  const selector = document.getElementById('tool-selector');
  const input = document.getElementById('tool-input');
  
  if (!selector.value) {
    alert('Please select a tool');
    return;
  }
  
  let params = {};
  if (input.value.trim()) {
    try {
      params = JSON.parse(input.value);
    } catch (e) {
      alert('Invalid JSON in parameters');
      return;
    }
  }
  
  const payload = {
    tool_name: selector.value,
    input: params,
    job_id: 'test_' + Date.now()
  };
  
  window.callToolFromFileMaker(JSON.stringify(payload));
}

// UI Update Functions
function updateConnectionStatus(status) {
  const statusEl = document.getElementById('connection-status');
  if (statusEl) {
    statusEl.textContent = status;
    statusEl.className = status.toLowerCase().replace(/[^a-z]/g, '-');
  }
}

function updateToolsDisplay(tools) {
  const toolsList = document.getElementById('tools-list');
  const toolSelector = document.getElementById('tool-selector');
  
  if (toolsList) {
    toolsList.innerHTML = tools.map(tool => 
      `<div class="tool-item">
        <strong>${tool.name}</strong>
        <p>${tool.description || 'No description'}</p>
      </div>`
    ).join('');
  }
  
  if (toolSelector) {
    toolSelector.innerHTML = '<option value="">Select a tool...</option>' +
      tools.map(tool => `<option value="${tool.name}">${tool.name}</option>`).join('');
  }
}

function updateToolCount(count) {
  const toolCountEl = document.getElementById('tool-count');
  if (toolCountEl) {
    toolCountEl.textContent = count;
  }
  
  const serverUrlEl = document.getElementById('server-url');
  if (serverUrlEl && MCP_SERVER) {
    serverUrlEl.textContent = MCP_SERVER;
  }
}

function logActivity(action, data) {
  const logEl = document.getElementById('activity-log') || document.getElementById('debug-log');
  if (logEl) {
    const entry = document.createElement('div');
    entry.className = 'log-entry';
    entry.innerHTML = `
      <span class="timestamp">${new Date().toLocaleTimeString()}</span>
      <span class="action">${action}</span>
      <pre class="data">${JSON.stringify(data, null, 2)}</pre>
    `;
    logEl.appendChild(entry);
    logEl.scrollTop = logEl.scrollHeight;
  }
}

function clearActivityLog() {
  const logEl = document.getElementById('activity-log');
  if (logEl) {
    logEl.innerHTML = '';
  }
}

// Setup clear debug button for usage mode
document.addEventListener('DOMContentLoaded', () => {
  const clearDebugBtn = document.getElementById('clear-debug-btn');
  if (clearDebugBtn) {
    clearDebugBtn.addEventListener('click', () => {
      const debugLog = document.getElementById('debug-log');
      if (debugLog) {
        debugLog.innerHTML = '';
      }
    });
  }
});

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
window.addEventListener('load', () => {
  fmCallScript("RequestMCPClientConfig", "");
});

// Legacy support
window.loadWidget = function() {
  console.log("FileMaker called loadWidget - requesting config");
  fmCallScript("RequestMCPClientConfig", "");
};
