// MCP Client Global Variables
let MCP_SERVER = null;
let AUTH_TOKEN = null;
let CLIENT_MODE = null;
let eventSource = null;
let isInitialized = false;

console.log("=== MCP CLIENT READY ===");

// Called by FileMaker on page load
window.initializeClient = function(configJson) {
  try {
    const config = JSON.parse(configJson);
    MCP_SERVER = config.MCP_SERVER;
    AUTH_TOKEN = config.AUTH_TOKEN || "";
    CLIENT_MODE = config.MODE || "usage";
    isInitialized = true;
    
    console.log("MCP Client initialized with config:", config);
    
    // Initialize UI and connect
    initializeUI();
    connectSSE();
  } catch (e) {
    console.error("Invalid config:", e.message);
    fmCallScript("HandleMCP_Error", "Invalid config: " + e.message);
  }
};

// Initialize UI based on current state
function initializeUI() {
  if (isInitialized) {
    document.getElementById('content-area').innerHTML = `
      <div style="padding: 20px; font-family: monospace;">
        <h2>MCP Client Connected</h2>
        <p>Server: ${MCP_SERVER}</p>
        <p>Mode: ${CLIENT_MODE}</p>
        <p>Status: <span id="status">Connecting...</span></p>
        <button onclick="connectSSE()" style="padding: 10px 20px; font-size: 16px; margin-right: 10px;">
          Reconnect SSE
        </button>
        <button onclick="disconnect()" style="padding: 10px 20px; font-size: 16px;">
          Disconnect
        </button>
        <button onclick="discoverTools()" style="padding: 10px 20px; font-size: 16px; margin-left: 10px;">
          Discover Tools
        </button>
        <h3>Messages:</h3>
        <div id="messages" style="border: 1px solid #ccc; height: 300px; overflow-y: auto; padding: 10px; background: #f5f5f5;"></div>
      </div>
    `;
  } else {
    document.getElementById('content-area').innerHTML = `
      <div style="padding: 20px; font-family: monospace;">
        <h2>MCP Client</h2>
        <p>Status: <span id="status">Waiting for FileMaker initialization...</span></p>
        <p>Call <code>initializeClient(config)</code> to start</p>
      </div>
    `;
  }
}

// SSE connection with fetch streaming to support Authorization headers
function connectSSE() {
  if (!isInitialized || !MCP_SERVER || !AUTH_TOKEN) {
    console.log("Client not initialized yet, skipping SSE connection");
    return;
  }
  
  console.log("\n--- Connecting to SSE ---");
  console.log("URL:", MCP_SERVER);
  console.log("Auth Token:", AUTH_TOKEN.substring(0, 20) + "...");
  
  fetch(MCP_SERVER, {
    method: 'GET',
    headers: {
      'Accept': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Authorization': `Bearer ${AUTH_TOKEN}`
    }
  })
  .then(response => {
    console.log("Response Status:", response.status);
    console.log("Response Headers:", Object.fromEntries(response.headers.entries()));
    
    if (!response.ok) {
      return response.text().then(errorText => {
        console.log("Error Response Body:", errorText);
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      });
    }
    
    console.log("SSE Connection opened successfully");
    document.getElementById('status').textContent = "Connected";
    
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    
    function readStream() {
      reader.read().then(({ done, value }) => {
        if (done) {
          console.log("SSE stream ended");
          document.getElementById('status').textContent = "Disconnected";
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
              console.log("SSE Message received:", data);
              const logDiv = document.getElementById('messages');
              logDiv.innerHTML += `<div>${new Date().toLocaleTimeString()}: ${data}</div>`;
              logDiv.scrollTop = logDiv.scrollHeight;
            }
          }
        }
        
        // Continue reading
        readStream();
      }).catch(error => {
        console.error("SSE read error:", error);
        document.getElementById('status').textContent = "Read Error";
      });
    }
    
    // Start reading the stream
    readStream();
    
    // Store for cleanup
    eventSource = { reader, close: () => reader.cancel() };
    
  })
  .catch(error => {
    console.error("SSE connection error:", error);
    document.getElementById('status').textContent = "Connection Failed";
  });
}

// FileMaker callback utility (supports both jsinFM and webkit)
function fmCallScript(scriptName, param) {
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
    console.warn(`FileMaker not available - would call script: ${scriptName}`, param);
  }
}

// Initialize waiting state on page load
document.addEventListener('DOMContentLoaded', () => {
  initializeUI();
  fmCallScript("RequestMCPClientConfig", "");
});

function disconnect() {
  if (eventSource && eventSource.close) {
    eventSource.close();
    console.log("SSE Connection closed");
    document.getElementById('status').textContent = "Disconnected";
  }
}

// Discover tools using JSON-RPC
function discoverTools() {
  if (!isInitialized || !MCP_SERVER || !AUTH_TOKEN) {
    console.log("Client not initialized yet, cannot discover tools");
    return;
  }
  
  console.log("\n--- Discovering Tools ---");
  
  // Use /tools endpoint to avoid "moof" response
  const jsonRpcUrl = MCP_SERVER.replace('/sse', '/tools');
  
  const toolsRequest = {
    jsonrpc: "2.0",
    id: Date.now(),
    method: "tools/list",
    params: {}
  };
  
  console.log("Tools Request URL:", jsonRpcUrl);
  console.log("Tools Request:", JSON.stringify(toolsRequest, null, 2));
  
  fetch(jsonRpcUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${AUTH_TOKEN}`
    },
    body: JSON.stringify(toolsRequest)
  })
  .then(response => {
    console.log("Tools Response Status:", response.status);
    console.log("Tools Response Headers:", Object.fromEntries(response.headers.entries()));
    
    if (!response.ok) {
      return response.text().then(errorText => {
        console.log("Tools Error Response Body:", errorText);
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      });
    }
    return response.json();
  })
  .then(result => {
    console.log("Tools Response JSON:", JSON.stringify(result, null, 2));
    console.log("Response type:", typeof result);
    console.log("Is array:", Array.isArray(result));
    console.log("Result keys:", Object.keys(result || {}));
    
    // Handle MCP protocol response format - tools are in result.tools
    const tools = result.result?.tools || result.tools || (Array.isArray(result) ? result : []);
    
    console.log("Extracted tools:", tools);
    console.log("Tools type:", typeof tools);
    console.log("Tools is array:", Array.isArray(tools));
    console.log("Tools length:", tools ? tools.length : 'undefined');
    
    if (tools && tools.length > 0) {
      console.log(`Found ${tools.length} tools!`);
      const logDiv = document.getElementById('messages');
      logDiv.innerHTML += `<div><strong>${new Date().toLocaleTimeString()}: Found ${tools.length} tools:</strong></div>`;
      
      tools.forEach((tool, index) => {
        const toolName = tool.Name || tool.name;
        const toolDesc = tool.Description || tool.description;
        console.log(`${index + 1}. ${toolName} - ${toolDesc}`);
        console.log("Tool object:", tool);
        logDiv.innerHTML += `<div>${index + 1}. ${toolName} - ${toolDesc}</div>`;
      });
      logDiv.scrollTop = logDiv.scrollHeight;
    } else {
      console.log("No tools found or unexpected response format");
      console.log("Raw result for debugging:", result);
      const logDiv = document.getElementById('messages');
      logDiv.innerHTML += `<div>${new Date().toLocaleTimeString()}: No tools found - check console for details</div>`;
      logDiv.scrollTop = logDiv.scrollHeight;
    }
  })
  .catch(error => {
    console.error("Tools discovery error:", error);
    const logDiv = document.getElementById('messages');
    logDiv.innerHTML += `<div><strong>${new Date().toLocaleTimeString()}: Tools Error:</strong> ${error.message}</div>`;
    logDiv.scrollTop = logDiv.scrollHeight;
  });
}

// Make functions global
window.connectSSE = connectSSE;
window.disconnect = disconnect;
window.discoverTools = discoverTools;
