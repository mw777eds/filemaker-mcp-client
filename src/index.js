// Save Point!!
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

// Discover all tools using Claris MCP session-based messaging
function discoverTools() {
  if (!isInitialized || !MCP_SERVER || !AUTH_TOKEN) {
    console.log("Client not initialized yet, cannot discover tools");
    return;
  }
  
  console.log("\n--- Discovering All Tools (Claris Session API) ---");
  
  // Extract session ID from the last SSE message if available
  const messagesDiv = document.getElementById('messages');
  const lastMessage = messagesDiv ? messagesDiv.lastElementChild?.textContent : '';
  const sessionMatch = lastMessage.match(/\/messages\?sessionId=([^"]+)/);
  
  if (!sessionMatch) {
    console.log("No session ID found in SSE messages");
    const logDiv = document.getElementById('messages');
    logDiv.innerHTML += `<div><strong>${new Date().toLocaleTimeString()}: Error:</strong> No session ID available for tools discovery</div>`;
    logDiv.scrollTop = logDiv.scrollHeight;
    return;
  }
  
  const sessionId = sessionMatch[1];
  const messagesUrl = `${MCP_SERVER.replace('/sse', '')}/messages?sessionId=${sessionId}`;
  const jsonRpcRequest = {
    jsonrpc: "2.0",
    id: Date.now(),
    method: "tools/list",
    params: {}
  };
  
  console.log("JSON-RPC Request:", JSON.stringify(jsonRpcRequest, null, 2));
  console.log("Sending to:", messagesUrl);
  
  fetch(messagesUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${AUTH_TOKEN}`,
      'Accept': 'application/json'
    },
    body: JSON.stringify(jsonRpcRequest)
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
    
    return response.text(); // Get as text first to see raw response
  })
  .then(text => {
    console.log("Raw Response:", text);
    
    // Try to parse as JSON
    try {
      const result = JSON.parse(text);
      console.log("Parsed JSON:", JSON.stringify(result, null, 2));
      
      // Handle JSON-RPC response format
      const tools = result.result?.tools || [];
      
      if (tools && Array.isArray(tools) && tools.length > 0) {
        console.log(`Found ${tools.length} total tools!`);
        const logDiv = document.getElementById('messages');
        logDiv.innerHTML += `<div><strong>${new Date().toLocaleTimeString()}: Found ${tools.length} total tools:</strong></div>`;
        
        // Separate developer tools from connection tools for better display
        const developerTools = tools.filter(tool => 
          ['retrieve_profile', 'get_connections', 'add_connection', 'remove_connection', 
           'get_tools', 'update_tool', 'refresh_connection', 'preflight_connection',
           'create_static_token', 'remove_static_token'].includes(tool.name)
        );
        
        const connectionTools = tools.filter(tool => 
          !['retrieve_profile', 'get_connections', 'add_connection', 'remove_connection', 
            'get_tools', 'update_tool', 'refresh_connection', 'preflight_connection',
            'create_static_token', 'remove_static_token'].includes(tool.name)
        );
        
        if (developerTools.length > 0) {
          logDiv.innerHTML += `<div><strong>Developer Tools (${developerTools.length}):</strong></div>`;
          developerTools.forEach((tool, index) => {
            console.log(`Developer ${index + 1}. ${tool.name} - ${tool.description}`);
            logDiv.innerHTML += `<div>&nbsp;&nbsp;${index + 1}. ${tool.name} - ${tool.description}</div>`;
          });
        }
        
        if (connectionTools.length > 0) {
          logDiv.innerHTML += `<div><strong>Connection Tools (${connectionTools.length}):</strong></div>`;
          connectionTools.forEach((tool, index) => {
            console.log(`Connection ${index + 1}. ${tool.name} - ${tool.description}`);
            logDiv.innerHTML += `<div>&nbsp;&nbsp;${index + 1}. ${tool.name} - ${tool.description}</div>`;
          });
        }
        
        logDiv.scrollTop = logDiv.scrollHeight;
      } else {
        console.log("No tools found in JSON-RPC response");
        const logDiv = document.getElementById('messages');
        logDiv.innerHTML += `<div>${new Date().toLocaleTimeString()}: No tools found in response</div>`;
        logDiv.scrollTop = logDiv.scrollHeight;
      }
      
    } catch (e) {
      console.log("Not JSON, raw text response:", text);
      const logDiv = document.getElementById('messages');
      logDiv.innerHTML += `<div>${new Date().toLocaleTimeString()}: Raw response: ${text.substring(0, 200)}${text.length > 200 ? '...' : ''}</div>`;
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
