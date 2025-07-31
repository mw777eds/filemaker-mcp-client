// MCP Client Global Variables
let MCP_SERVER = null;
let AUTH_TOKEN = null;
let CLIENT_MODE = null;
let sse = null;
let availableTools = [];
let isInitialized = false;

// Called by FileMaker on page load
window.initializeClient = function(configJson) {
  try {
    const config = JSON.parse(configJson);
    MCP_SERVER = config.MCP_SERVER;
    AUTH_TOKEN = config.AUTH_TOKEN || "";
    CLIENT_MODE = config.MODE || "usage";
    isInitialized = true;
    
    console.log("MCP Client initialized with config:", config);
    
    // Initialize UI based on mode
    initializeUI(CLIENT_MODE);
    
    // Now that we're initialized, connect to server
    connectSSE();
    // Note: Tool discovery will happen when user requests it, not automatically
  } catch (e) {
    fmCallScript("HandleMCP_Error", "Invalid config: " + e.message);
  }
};

// Initialize UI based on operating mode
function initializeUI(mode) {
  const contentArea = document.getElementById('content-area');
  const modeIndicator = document.getElementById('mode-indicator');
  
  modeIndicator.textContent = `Mode: ${mode}`;
  updateConnectionStatus("Initializing...");
  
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
        <div class="section-header">
          <h3>Available Tools (${availableTools.length})</h3>
          <div class="header-controls">
            <button id="refresh-tools-btn" class="secondary">Refresh Tools</button>
            <input type="text" id="tool-search" placeholder="Search tools..." class="search-input">
          </div>
        </div>
        <div id="tools-list" class="tools-list">
          <div class="no-tools">Click "Refresh Tools" to discover available tools</div>
        </div>
      </div>
      
      <div class="inspector-section">
        <div class="tabs">
          <button class="tab-btn active" data-tab="test">Test Tool</button>
          <button class="tab-btn" data-tab="schema">Schema</button>
          <button class="tab-btn" data-tab="history">History</button>
        </div>
        
        <div id="test-tab" class="tab-content active">
          <select id="tool-selector">
            <option value="">Select a tool...</option>
          </select>
          <div id="schema-preview" class="schema-preview"></div>
          <textarea id="tool-input" placeholder="Enter JSON parameters (or use schema helper above)"></textarea>
          <div class="test-controls">
            <button id="test-tool-btn">Test Tool</button>
            <button id="clear-input-btn" class="secondary">Clear</button>
          </div>
        </div>
        
        <div id="schema-tab" class="tab-content">
          <div id="schema-viewer" class="schema-viewer">
            <div class="no-selection">Select a tool to view its schema</div>
          </div>
        </div>
        
        <div id="history-tab" class="tab-content">
          <div class="history-controls">
            <input type="text" id="history-search" placeholder="Search history..." class="search-input">
            <select id="history-filter">
              <option value="all">All Calls</option>
              <option value="success">Success</option>
              <option value="error">Errors</option>
            </select>
            <button id="clear-history-btn" class="secondary">Clear History</button>
          </div>
          <div id="history-list" class="history-list"></div>
        </div>
      </div>
      
      <div class="log-section">
        <h3>Live Activity</h3>
        <div id="activity-log" class="log-container"></div>
        <button id="clear-log-btn" class="secondary">Clear Log</button>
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
  const clearInputBtn = document.getElementById('clear-input-btn');
  const clearHistoryBtn = document.getElementById('clear-history-btn');
  const refreshToolsBtn = document.getElementById('refresh-tools-btn');
  const toolSearch = document.getElementById('tool-search');
  const toolSelector = document.getElementById('tool-selector');
  const historySearch = document.getElementById('history-search');
  const historyFilter = document.getElementById('history-filter');
  
  // Tab switching
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', (e) => switchTab(e.target.dataset.tab));
  });
  
  // Tool testing
  if (testBtn) {
    testBtn.addEventListener('click', testSelectedTool);
  }
  
  if (clearInputBtn) {
    clearInputBtn.addEventListener('click', () => {
      document.getElementById('tool-input').value = '';
    });
  }
  
  // Tool selection and schema preview
  if (toolSelector) {
    toolSelector.addEventListener('change', (e) => {
      updateSchemaPreview(e.target.value);
      updateSchemaViewer(e.target.value);
    });
  }
  
  // Search and filtering
  if (toolSearch) {
    toolSearch.addEventListener('input', (e) => filterTools(e.target.value));
  }
  
  if (historySearch) {
    historySearch.addEventListener('input', (e) => filterHistory());
  }
  
  if (historyFilter) {
    historyFilter.addEventListener('change', (e) => filterHistory());
  }
  
  // Clear functions
  if (clearLogBtn) {
    clearLogBtn.addEventListener('click', clearActivityLog);
  }
  
  if (clearHistoryBtn) {
    clearHistoryBtn.addEventListener('click', clearHistory);
  }
  
  if (refreshToolsBtn) {
    refreshToolsBtn.addEventListener('click', refreshToolList);
  }
}

// SSE connect/retry logic with exponential backoff using fetch streaming
function connectSSE(retryMs = 5000) {
  if (!isInitialized) {
    console.log("Client not initialized yet, skipping SSE connection");
    return;
  }
  
  if (!MCP_SERVER) {
    fmCallScript("HandleMCP_Error", "Missing MCP_SERVER in config.");
    return;
  }
  
  updateConnectionStatus("Connecting...");
  console.log("Attempting SSE connection to:", MCP_SERVER);
  
  // Use fetch with streaming to support Bearer auth headers
  console.log("SSE Request details:");
  console.log("URL:", MCP_SERVER);
  console.log("Headers:", {
    'Accept': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Authorization': AUTH_TOKEN
  });
  
  fetch(MCP_SERVER, {
    method: 'GET',
    headers: {
      'Accept': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Authorization': AUTH_TOKEN
    }
  })
  .then(response => {
    console.log("SSE Response received:");
    console.log("Status:", response.status);
    console.log("StatusText:", response.statusText);
    console.log("Headers:", Object.fromEntries(response.headers.entries()));
    
    if (!response.ok) {
      // Read the error response body since it's JSON
      return response.text().then(errorText => {
        console.log("SSE Error response body:", errorText);
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      });
    }
    
    console.log("SSE connection opened successfully");
    logToFileMaker("SSE connected");
    updateConnectionStatus("Connected");
    
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    
    function readStream() {
      reader.read().then(({ done, value }) => {
        if (done) {
          console.log("SSE stream ended");
          logToFileMaker("SSE stream ended");
          updateConnectionStatus("Disconnected");
          
          // Retry connection with backoff
          if (retryMs < 30000) {
            console.log(`Stream ended - retrying in ${retryMs}ms`);
            setTimeout(() => connectSSE(Math.min(retryMs * 2, 30000)), retryMs);
          } else {
            logToFileMaker("SSE connection abandoned after multiple stream failures");
            updateConnectionStatus("Connection abandoned");
          }
          return;
        }
        
        // Decode the chunk and add to buffer
        buffer += decoder.decode(value, { stream: true });
        
        // Process complete SSE messages
        const lines = buffer.split('\n');
        buffer = lines.pop() || ''; // Keep incomplete line in buffer
        
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const data = line.slice(6); // Remove 'data: ' prefix
            if (data.trim()) {
              try {
                const parsedData = JSON.parse(data);
                logActivity("Received tool call", parsedData);
                
                // Add to history as inbound call - handle different message formats
                const toolName = parsedData.method === "tools/call" ? parsedData.params?.name : parsedData.tool_name;
                const toolInput = parsedData.params?.arguments || parsedData.input;
                
                addToHistory('inbound', toolName, toolInput, null);
                
                fmCallScript("HandleMCP_ToolCall", JSON.stringify(parsedData));
              } catch (e) {
                console.error("Failed to parse SSE data:", data, e);
                fmCallScript("HandleMCP_Error", "Invalid SSE message: " + e.message);
              }
            }
          }
        }
        
        // Continue reading
        readStream();
      }).catch(error => {
        console.error("SSE read error:", error);
        logToFileMaker("SSE read error: " + error.message);
        updateConnectionStatus("Connection failed");
        
        // Retry connection with backoff
        if (retryMs < 30000) {
          console.log(`Stream read error - retrying in ${retryMs}ms`);
          setTimeout(() => connectSSE(Math.min(retryMs * 2, 30000)), retryMs);
        } else {
          logToFileMaker("SSE connection abandoned after multiple read errors");
          updateConnectionStatus("Connection abandoned");
        }
      });
    }
    
    // Start reading the stream
    readStream();
    
    // Store the reader for potential cleanup
    sse = { reader, close: () => reader.cancel() };
    
  })
  .catch(error => {
    console.error("SSE connection error:", error);
    
    // Parse the error message to see if we got a JSON error response
    let errorDetails = error.message;
    try {
      if (errorDetails.includes('{')) {
        const jsonStart = errorDetails.indexOf('{');
        const jsonPart = errorDetails.substring(jsonStart);
        const parsedError = JSON.parse(jsonPart);
        console.log("Parsed SSE error:", parsedError);
        errorDetails = parsedError.error || parsedError.message || errorDetails;
      }
    } catch (e) {
      // Ignore JSON parsing errors
    }
    
    // Check if it's a server error (5xx) vs client error (4xx)
    if (error.message.includes('HTTP 5')) {
      logToFileMaker("Server error (500): " + errorDetails);
      updateConnectionStatus("Server error");
      
      // For server errors, don't retry as aggressively - might be a protocol issue
      if (retryMs < 30000) {
        console.log(`Server error - retrying in ${retryMs}ms`);
        setTimeout(() => connectSSE(Math.min(retryMs * 2, 30000)), retryMs);
      } else {
        logToFileMaker("SSE connection abandoned - server may not support SSE or requires different auth");
        updateConnectionStatus("SSE not supported");
      }
    } else if (error.message.includes('HTTP 4')) {
      logToFileMaker("Client error (4xx): " + errorDetails + " - check auth token");
      updateConnectionStatus("Auth failed");
      // Don't retry on auth errors
    } else {
      logToFileMaker("SSE connection failed: " + errorDetails);
      updateConnectionStatus("Connection failed");
      
      // Retry connection for other errors
      if (retryMs < 30000) {
        setTimeout(() => connectSSE(Math.min(retryMs * 2, 30000)), retryMs);
      } else {
        logToFileMaker("SSE connection abandoned - check server URL and auth token");
        updateConnectionStatus("Connection abandoned");
      }
    }
  });
}

// Dynamic tool discovery
function refreshToolList() {
  if (!isInitialized || !MCP_SERVER) {
    console.log("Client not initialized yet, skipping tool discovery");
    return;
  }
  
  // For tools endpoint, use standard MCP protocol
  const toolsRequest = {
    jsonrpc: "2.0",
    id: Date.now(),
    method: "tools/list"
  };
  
  console.log("Tools Request details:");
  console.log("URL:", MCP_SERVER);
  console.log("Method: POST");
  console.log("Headers:", {
    'Authorization': AUTH_TOKEN,
    'Content-Type': 'application/json'
  });
  console.log("Body:", JSON.stringify(toolsRequest, null, 2));
  
  fetch(MCP_SERVER, {
    method: 'POST',
    headers: { 
      'Authorization': AUTH_TOKEN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(toolsRequest)
  })
    .then(res => {
      console.log("Tools Response received:");
      console.log("Status:", res.status);
      console.log("StatusText:", res.statusText);
      console.log("Headers:", Object.fromEntries(res.headers.entries()));
      
      if (!res.ok) {
        return res.text().then(errorText => {
          console.log("Error response body:", errorText);
          throw new Error(`HTTP ${res.status}: ${errorText}`);
        });
      }
      return res.json();
    })
    .then(response => {
      console.log("Tools Response JSON:", response);
      const tools = response.result || response.tools || response || [];
      console.log("Parsed tools:", tools);
      availableTools = tools;
      updateToolsDisplay(tools);
      updateToolCount(tools.length);
      fmCallScript("HandleMCP_ToolList", JSON.stringify(tools));
    })
    .catch(err => fmCallScript("HandleMCP_Error", err.message));
}

// Outbound tool call, triggered from FileMaker
window.callToolFromFileMaker = function(jsonString) {
  if (!isInitialized) {
    fmCallScript("HandleMCP_Error", "Client not initialized - cannot call tools");
    return;
  }
  
  let payload;
  try {
    payload = JSON.parse(jsonString);
  } catch (err) {
    fmCallScript("HandleMCP_Error", "Bad JSON: " + err.message);
    return;
  }
  
  logActivity("Calling tool", payload);
  
  // Use the same endpoint for tool calls
  console.log("Tool Call Request details:");
  console.log("URL:", MCP_SERVER);
  console.log("Method: POST");
  console.log("Headers:", {
    "Content-Type": "application/json",
    "Authorization": AUTH_TOKEN
  });
  console.log("Payload:", JSON.stringify(payload, null, 2));
  
  fetch(MCP_SERVER, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": AUTH_TOKEN
    },
    body: JSON.stringify(payload)
  })
    .then(res => {
      console.log("Tool Call Response received:");
      console.log("Status:", res.status);
      console.log("StatusText:", res.statusText);
      console.log("Headers:", Object.fromEntries(res.headers.entries()));
      
      if (!res.ok) {
        return res.text().then(errorText => {
          console.log("Tool call error response body:", errorText);
          throw new Error(`HTTP ${res.status}: ${errorText}`);
        });
      }
      return res.json();
    })
    .then(result => {
      console.log("Tool Call Response JSON:", result);
      logActivity("Tool response", result);
      
      // Update history with response
      const historyItem = toolCallHistory.find(item => 
        item.toolName === payload.params?.name && 
        item.type === 'outbound' && 
        !item.output && !item.error
      );
      if (historyItem) {
        historyItem.output = result;
        historyItem.status = 'success';
      }
      
      fmCallScript("HandleMCP_ToolResponse", JSON.stringify(result));
    })
    .catch(err => {
      // Update history with error
      const historyItem = toolCallHistory.find(item => 
        item.toolName === payload.tool_name && 
        item.type === 'outbound' && 
        !item.output && !item.error
      );
      if (historyItem) {
        historyItem.error = err.message;
        historyItem.status = 'error';
      }
      
      fmCallScript("HandleMCP_Error", err.message);
    });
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
  
  // Use standard MCP protocol format
  const payload = {
    jsonrpc: "2.0",
    id: Date.now(),
    method: "tools/call",
    params: {
      name: selector.value,
      arguments: params
    }
  };
  
  // Add to history as outbound call
  addToHistory('outbound', selector.value, params, null);
  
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
      `<div class="tool-item" data-tool-name="${tool.Name || tool.name}">
        <div class="tool-header">
          <strong class="tool-name">${tool.Name || tool.name}</strong>
          <span class="tool-id">${tool.ID || ''}</span>
        </div>
        <p class="tool-description">${tool.Description || tool.description || 'No description'}</p>
        <div class="tool-meta">
          <span class="tool-enabled ${tool.Enabled ? 'enabled' : 'disabled'}">
            ${tool.Enabled ? '✓ Enabled' : '✗ Disabled'}
          </span>
        </div>
      </div>`
    ).join('');
    
    // Add click handlers for tool selection
    toolsList.querySelectorAll('.tool-item').forEach(item => {
      item.addEventListener('click', () => {
        const toolName = item.dataset.toolName;
        if (toolSelector) {
          toolSelector.value = toolName;
          updateSchemaPreview(toolName);
          updateSchemaViewer(toolName);
        }
      });
    });
  }
  
  if (toolSelector) {
    toolSelector.innerHTML = '<option value="">Select a tool...</option>' +
      tools.map(tool => `<option value="${tool.Name || tool.name}">${tool.Name || tool.name}</option>`).join('');
  }
  
  // Update tools count
  const toolsHeader = document.querySelector('.tools-section h3');
  if (toolsHeader) {
    toolsHeader.textContent = `Available Tools (${tools.length})`;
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
  // Check if we're in FileMaker environment
  if (window.FM && typeof window.FM.PerformScript === "function") {
    console.log(`Calling FileMaker script: ${scriptName}`);
    FM.PerformScript(scriptName, param);
  } else if (
    window.webkit &&
    window.webkit.messageHandlers &&
    window.webkit.messageHandlers[scriptName]
  ) {
    console.log(`Calling FileMaker webkit handler: ${scriptName}`);
    window.webkit.messageHandlers[scriptName].postMessage(param);
  } else {
    // In development/browser environment - just log, don't simulate
    console.warn(`FileMaker not available - would call script: ${scriptName}`, param);
  }
}

function logToFileMaker(msg) {
  fmCallScript("HandleMCP_Log", msg);
}

// Show waiting state until initialized
function showWaitingState() {
  const contentArea = document.getElementById('content-area');
  const modeIndicator = document.getElementById('mode-indicator');
  
  modeIndicator.textContent = 'Waiting for initialization...';
  updateConnectionStatus("Not initialized");
  
  contentArea.innerHTML = `
    <div class="waiting-panel">
      <div class="waiting-message">
        <h3>MCP Client Ready</h3>
        <p>Waiting for FileMaker to initialize the client...</p>
        <div class="status-indicator">
          <span class="status-dot"></span>
          Ready to receive configuration
        </div>
      </div>
    </div>
  `;
}

// Initialize waiting state on page load - NO SCRIPT CALLS
document.addEventListener('DOMContentLoaded', () => {
  showWaitingState();
});

// Backup: also try on window load in case DOMContentLoaded already fired
window.addEventListener('load', () => {
  // Only show waiting state if we haven't initialized yet
  if (!isInitialized) {
    showWaitingState();
  }
});

// Enhanced MCP Inspector Features
let toolCallHistory = [];

// Tab switching
function switchTab(tabName) {
  // Update tab buttons
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  
  // Update tab content
  document.querySelectorAll('.tab-content').forEach(content => {
    content.classList.toggle('active', content.id === `${tabName}-tab`);
  });
  
  // Load history if switching to history tab
  if (tabName === 'history') {
    updateHistoryDisplay();
  }
}

// Schema preview in test tab
function updateSchemaPreview(toolName) {
  const preview = document.getElementById('schema-preview');
  if (!preview) return;
  
  const tool = availableTools.find(t => (t.Name || t.name) === toolName);
  if (!tool || !tool.InputSchema) {
    preview.innerHTML = '';
    return;
  }
  
  const schema = tool.InputSchema;
  const properties = schema.properties || {};
  
  preview.innerHTML = `
    <div class="schema-helper">
      <h4>Parameters:</h4>
      <div class="schema-properties">
        ${Object.entries(properties).map(([key, prop]) => `
          <div class="schema-property">
            <span class="prop-name">${key}</span>
            <span class="prop-type">${prop.type}</span>
            ${prop.isOptional ? '<span class="prop-optional">optional</span>' : '<span class="prop-required">required</span>'}
            ${prop.description ? `<span class="prop-desc">${prop.description}</span>` : ''}
          </div>
        `).join('')}
      </div>
      <button id="generate-template-btn" class="secondary">Generate Template</button>
    </div>
  `;
  
  // Add template generation
  const generateBtn = document.getElementById('generate-template-btn');
  if (generateBtn) {
    generateBtn.addEventListener('click', () => generateInputTemplate(toolName));
  }
}

// Full schema viewer
function updateSchemaViewer(toolName) {
  const viewer = document.getElementById('schema-viewer');
  if (!viewer) return;
  
  const tool = availableTools.find(t => (t.Name || t.name) === toolName);
  if (!tool) {
    viewer.innerHTML = '<div class="no-selection">Select a tool to view its schema</div>';
    return;
  }
  
  viewer.innerHTML = `
    <div class="schema-details">
      <div class="tool-info">
        <h4>${tool.Name || tool.name}</h4>
        <p class="tool-title">${tool.Title || tool.title || ''}</p>
        <p class="tool-description">${tool.Description || tool.description || 'No description'}</p>
        <div class="tool-status">
          Status: <span class="${tool.Enabled ? 'enabled' : 'disabled'}">
            ${tool.Enabled ? 'Enabled' : 'Disabled'}
          </span>
        </div>
      </div>
      
      <div class="schema-json">
        <h5>Input Schema:</h5>
        <pre class="json-display">${JSON.stringify(tool.InputSchema || {}, null, 2)}</pre>
      </div>
    </div>
  `;
}

// Generate input template
function generateInputTemplate(toolName) {
  const tool = availableTools.find(t => (t.Name || t.name) === toolName);
  if (!tool || !tool.InputSchema) return;
  
  const properties = tool.InputSchema.properties || {};
  const template = {};
  
  Object.entries(properties).forEach(([key, prop]) => {
    if (prop.type === 'string') {
      template[key] = prop.defaultValue || '';
    } else if (prop.type === 'number') {
      template[key] = prop.defaultValue || 0;
    } else if (prop.type === 'boolean') {
      template[key] = prop.defaultValue || false;
    } else if (prop.type === 'array') {
      template[key] = [];
    } else {
      template[key] = null;
    }
  });
  
  const input = document.getElementById('tool-input');
  if (input) {
    input.value = JSON.stringify(template, null, 2);
  }
}

// Tool filtering
function filterTools(searchTerm) {
  const toolItems = document.querySelectorAll('.tool-item');
  const term = searchTerm.toLowerCase();
  
  toolItems.forEach(item => {
    const toolName = item.querySelector('.tool-name').textContent.toLowerCase();
    const toolDesc = item.querySelector('.tool-description').textContent.toLowerCase();
    const matches = toolName.includes(term) || toolDesc.includes(term);
    item.style.display = matches ? 'block' : 'none';
  });
}

// History management
function addToHistory(type, toolName, input, output, error = null) {
  const historyItem = {
    id: Date.now(),
    timestamp: new Date(),
    type: type, // 'outbound' or 'inbound'
    toolName: toolName,
    input: input,
    output: output,
    error: error,
    status: error ? 'error' : 'success'
  };
  
  toolCallHistory.unshift(historyItem);
  
  // Keep only last 100 items
  if (toolCallHistory.length > 100) {
    toolCallHistory = toolCallHistory.slice(0, 100);
  }
  
  // Update history display if visible
  if (document.querySelector('#history-tab.active')) {
    updateHistoryDisplay();
  }
}

function updateHistoryDisplay() {
  const historyList = document.getElementById('history-list');
  if (!historyList) return;
  
  const filteredHistory = getFilteredHistory();
  
  if (filteredHistory.length === 0) {
    historyList.innerHTML = '<div class="no-history">No tool calls in history</div>';
    return;
  }
  
  historyList.innerHTML = filteredHistory.map(item => `
    <div class="history-item ${item.status}" data-id="${item.id}">
      <div class="history-header">
        <span class="history-tool">${item.toolName}</span>
        <span class="history-type ${item.type}">${item.type}</span>
        <span class="history-time">${item.timestamp.toLocaleTimeString()}</span>
        <span class="history-status ${item.status}">${item.status}</span>
      </div>
      <div class="history-details">
        <div class="history-input">
          <strong>Input:</strong>
          <pre>${JSON.stringify(item.input, null, 2)}</pre>
        </div>
        ${item.output ? `
          <div class="history-output">
            <strong>Output:</strong>
            <pre>${JSON.stringify(item.output, null, 2)}</pre>
          </div>
        ` : ''}
        ${item.error ? `
          <div class="history-error">
            <strong>Error:</strong>
            <pre>${item.error}</pre>
          </div>
        ` : ''}
      </div>
    </div>
  `).join('');
  
  // Add click handlers for expanding details
  historyList.querySelectorAll('.history-item').forEach(item => {
    item.addEventListener('click', () => {
      item.classList.toggle('expanded');
    });
  });
}

function getFilteredHistory() {
  const searchTerm = document.getElementById('history-search')?.value.toLowerCase() || '';
  const filterType = document.getElementById('history-filter')?.value || 'all';
  
  return toolCallHistory.filter(item => {
    const matchesSearch = !searchTerm || 
      item.toolName.toLowerCase().includes(searchTerm) ||
      JSON.stringify(item.input).toLowerCase().includes(searchTerm);
    
    const matchesFilter = filterType === 'all' || item.status === filterType;
    
    return matchesSearch && matchesFilter;
  });
}

function filterHistory() {
  updateHistoryDisplay();
}

function clearHistory() {
  toolCallHistory = [];
  updateHistoryDisplay();
}

// Legacy support - just show waiting state, NO SCRIPT CALLS
window.loadWidget = function() {
  console.log("FileMaker called loadWidget");
  // Only show waiting state if we haven't initialized yet
  if (!isInitialized) {
    showWaitingState();
  }
};
