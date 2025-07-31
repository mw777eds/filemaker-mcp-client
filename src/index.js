// SIMPLE SSE CONNECTION TEST
// Hard-coded credentials for testing
const SSE_URL = "https://mcp.connect.claris.com/sse";
const AUTH_TOKEN = "eyJhbGciOiJSUzI1NiIsImtpZCI6IjJSMHV3NnBIZEVDZzlHQ0pTc0dCVncrSnJuWlJZNjEyeVlJVjhCbTFpc2siLCJ0eXAiOiJKV1QifQ.eyJhdF9oYXNoIjoiQ1YweHNMYkdUQUFUb0R3Q1lkUXgiLCJhdWQiOlsiNDMyaGJva2ZxOW1nYnNzYzN0dDk1azQ1bnUiXSwiY3VzdG9tOm1hZy51c2VySWQiOjY5OCwiZW1haWwiOiJtaWNoYWVsLndhbGxhY2VAZW1wb3dlcmVkZHMuY29tIiwiZXhwIjoxNzUzOTI2MzMwLCJpYXQiOjE3NTM5MjI3MzAsImlzcyI6ImNsYXJpcy5jb20iLCJub25jZSI6IndRUW1OYnVOUnVXa2IlMkJxM2EzSExKUSUzRCUzRCIsInN1YiI6IjM4N2M5MDc4LTJhYmUtNGVlMy05OTEwLWY3ZDkyN2FlODgxOSIsInRva2VuX3VzZSI6ImlkIn0.k3GqzDF-PCmM63CNwT_OEDyncbiP8aqas_rG91P6aU-ZLzA4Tnv5tfkhy4xp9-e1tlj8eCSRoZqiXLnVLH-oP2kq50xrF7ocOIlkDyl6slwbL1HmVQULNP655gvsAkWqbXo0k1l2izvkLNBLNltGFYA0SOiz4WHyBqmeUJeQfrQrTpVqGeumYTRW2JN31aFP6nxfPSlJw_4csNDZgSzswCHSOs1h_fxbSciI4uyZSQ6wYp7L8Y47GxoNYFl7-iKCyWOOB2ekjx58CBRktY-ADQVDAAJWG6US8I9mVc7dlfqIQ1cJFiQD7omYWAVIVtNKPPLeyy-3EVRBc87Hqj_wd4bL3ni6uj23bIHik_CaXAnAlEOftrjcAmURhG-OZzFZzQrNUnuxucAhqfz2tNyrZ6N0Y7lbqSbuOT3je4tAy3S_AWJ2HqqplKuLsQNH2UYr0CQych1biENjUwywvhxlee8L5Ur7cjbKcMtBJEA7XNDHqpt9tvIHD5OgLguGLqfCOEy9hczWJEZK_ljTeUnfIqEjtaXbcLQ7B-J55MD7InAbJgL5JHFnP5_n2vsFnDl1aPPZ6o6Cv9ItIA0L-xcSpnoTb6As6-DeCGwTdvee6RpSPnZcbrXdCOWUkqb-AM_r7aoY6qQCJQ6HU_hCD2PzHmurTwCYUL-da-IjnIYNxFQ";

console.log("=== SIMPLE SSE CONNECTION TEST ===");
console.log("SSE URL:", SSE_URL);
console.log("Token length:", AUTH_TOKEN.length);

let eventSource = null;

// Simple SSE connection - exactly like EventSource would do it
function connectSSE() {
  console.log("\n--- Connecting to SSE ---");
  console.log("URL:", SSE_URL);
  
  // EventSource doesn't support custom headers, so we can't send Authorization
  // But let's try the basic EventSource connection first
  eventSource = new EventSource(SSE_URL);
  
  eventSource.onopen = function(event) {
    console.log("SSE Connection opened:", event);
    document.getElementById('status').textContent = "Connected";
  };
  
  eventSource.onmessage = function(event) {
    console.log("SSE Message received:", event.data);
    const logDiv = document.getElementById('messages');
    logDiv.innerHTML += `<div>${new Date().toLocaleTimeString()}: ${event.data}</div>`;
    logDiv.scrollTop = logDiv.scrollHeight;
  };
  
  eventSource.onerror = function(event) {
    console.log("SSE Error:", event);
    console.log("ReadyState:", eventSource.readyState);
    document.getElementById('status').textContent = "Error - ReadyState: " + eventSource.readyState;
  };
}

// Start the connection when page loads
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('content-area').innerHTML = `
    <div style="padding: 20px; font-family: monospace;">
      <h2>Simple SSE Connection Test</h2>
      <p>Status: <span id="status">Not connected</span></p>
      <button onclick="connectSSE()" style="padding: 10px 20px; font-size: 16px; margin-right: 10px;">
        Connect SSE
      </button>
      <button onclick="disconnect()" style="padding: 10px 20px; font-size: 16px;">
        Disconnect
      </button>
      <h3>Messages:</h3>
      <div id="messages" style="border: 1px solid #ccc; height: 300px; overflow-y: auto; padding: 10px; background: #f5f5f5;"></div>
    </div>
  `;
  
  // Auto-connect after 1 second
  setTimeout(connectSSE, 1000);
});

function disconnect() {
  if (eventSource) {
    eventSource.close();
    console.log("SSE Connection closed");
    document.getElementById('status').textContent = "Disconnected";
  }
}

// Make functions global
window.connectSSE = connectSSE;
window.disconnect = disconnect;
