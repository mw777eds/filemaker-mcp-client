// SIMPLE MCP CONNECTION TEST
// Hard-coded credentials for testing
const SSE_SERVER = "https://mcp.connect.claris.com/sse";
const MCP_SERVER = "https://mcp.connect.claris.com";  // Base URL for JSON-RPC calls
const AUTH_TOKEN = "eyJhbGciOiJSUzI1NiIsImtpZCI6IjJSMHV3NnBIZEVDZzlHQ0pTc0dCVncrSnJuWlJZNjEyeVlJVjhCbTFpc2siLCJ0eXAiOiJKV1QifQ.eyJhdF9oYXNoIjoiQ1YweHNMYkdUQUFUb0R3Q1lkUXgiLCJhdWQiOlsiNDMyaGJva2ZxOW1nYnNzYzN0dDk1azQ1bnUiXSwiY3VzdG9tOm1hZy51c2VySWQiOjY5OCwiZW1haWwiOiJtaWNoYWVsLndhbGxhY2VAZW1wb3dlcmVkZHMuY29tIiwiZXhwIjoxNzUzOTI2MzMwLCJpYXQiOjE3NTM5MjI3MzAsImlzcyI6ImNsYXJpcy5jb20iLCJub25jZSI6IndRUW1OYnVOUnVXa2IlMkJxM2EzSExKUSUzRCUzRCIsInN1YiI6IjM4N2M5MDc4LTJhYmUtNGVlMy05OTEwLWY3ZDkyN2FlODgxOSIsInRva2VuX3VzZSI6ImlkIn0.k3GqzDF-PCmM63CNwT_OEDyncbiP8aqas_rG91P6aU-ZLzA4Tnv5tfkhy4xp9-e1tlj8eCSRoZqiXLnVLH-oP2kq50xrF7ocOIlkDyl6slwbL1HmVQULNP655gvsAkWqbXo0k1l2izvkLNBLNltGFYA0SOiz4WHyBqmeUJeQfrQrTpVqGeumYTRW2JN31aFP6nxfPSlJw_4csNDZgSzswCHSOs1h_fxbSciI4uyZSQ6wYp7L8Y47GxoNYFl7-iKCyWOOB2ekjx58CBRktY-ADQVDAAJWG6US8I9mVc7dlfqIQ1cJFiQD7omYWAVIVtNKPPLeyy-3EVRBc87Hqj_wd4bL3ni6uj23bIHik_CaXAnAlEOftrjcAmURhG-OZzFZzQrNUnuxucAhqfz2tNyrZ6N0Y7lbqSbuOT3je4tAy3S_AWJ2HqqplKuLsQNH2UYr0CQych1biENjUwywvhxlee8L5Ur7cjbKcMtBJEA7XNDHqpt9tvIHD5OgLguGLqfCOEy9hczWJEZK_ljTeUnfIqEjtaXbcLQ7B-J55MD7InAbJgL5JHFnP5_n2vsFnDl1aPPZ6o6Cv9ItIA0L-xcSpnoTb6As6-DeCGwTdvee6RpSPnZcbrXdCOWUkqb-AM_r7aoY6qQCJQ6HU_hCD2PzHmurTwCYUL-da-IjnIYNxFQ";

console.log("=== SIMPLE MCP CONNECTION TEST ===");
console.log("SSE Server:", SSE_SERVER);
console.log("MCP Server:", MCP_SERVER);
console.log("Token length:", AUTH_TOKEN.length);

// Step 1: Try to initialize MCP connection
function testMCPConnection() {
  console.log("\n--- Step 1: Initialize MCP Connection ---");
  
  const initRequest = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      clientInfo: { name: "Simple Test Client", version: "1.0.0" }
    }
  };
  
  console.log("Request:", JSON.stringify(initRequest, null, 2));
  
  fetch(MCP_SERVER, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': AUTH_TOKEN
    },
    body: JSON.stringify(initRequest)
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
    return response.json();
  })
  .then(result => {
    console.log("SUCCESS! Initialize Response:", JSON.stringify(result, null, 2));
    
    // Step 2: If initialize worked, try tools/list
    testToolsList();
  })
  .catch(error => {
    console.error("FAILED! Initialize Error:", error);
  });
}

// Step 2: Try to list tools
function testToolsList() {
  console.log("\n--- Step 2: List Tools ---");
  
  const toolsRequest = {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {}
  };
  
  console.log("Request:", JSON.stringify(toolsRequest, null, 2));
  
  fetch(MCP_SERVER, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': AUTH_TOKEN
    },
    body: JSON.stringify(toolsRequest)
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
    return response.json();
  })
  .then(result => {
    console.log("SUCCESS! Tools List Response:", JSON.stringify(result, null, 2));
    
    if (result.result && result.result.length > 0) {
      console.log(`Found ${result.result.length} tools!`);
      result.result.forEach((tool, index) => {
        console.log(`${index + 1}. ${tool.name || tool.Name} - ${tool.description || tool.Description}`);
      });
    }
  })
  .catch(error => {
    console.error("FAILED! Tools List Error:", error);
  });
}

// Start the test when page loads
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('content-area').innerHTML = `
    <div style="padding: 20px; font-family: monospace;">
      <h2>Simple MCP Connection Test</h2>
      <p>Check the browser console for detailed logs...</p>
      <button onclick="testMCPConnection()" style="padding: 10px 20px; font-size: 16px;">
        Test MCP Connection
      </button>
    </div>
  `;
  
  // Auto-start the test
  setTimeout(testMCPConnection, 1000);
});

// Make functions global so button can call them
window.testMCPConnection = testMCPConnection;
window.testToolsList = testToolsList;
