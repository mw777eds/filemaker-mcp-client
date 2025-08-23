/* MCP Workflow Harness — standalone test runner
   Accepts config via:
   - window.setHarnessConfig(jsonString)
   - Manual JSON prompt
   - LocalStorage ("mcp-harness-config")
*/

const state = {
  MCP_SERVER: '',
  AUTH_TOKEN: '',
  ORG_ID: '',
  CTX_ID: '',
  globalSessionId: '',
  globalReader: null,
  branch: {
    id: '',
    ssePath: '',
    staticToken: '',
    sessionId: '',
    reader: null
  }
};

// Expose a FileMaker-friendly setter
window.setHarnessConfig = function setHarnessConfig(jsonString) {
  try {
    const cfg = JSON.parse(jsonString);
    applyConfig(cfg);
    saveConfig();
    log('Config loaded from FileMaker', 'ok');
  } catch (e) {
    log(`Invalid config JSON: ${e.message}`, 'err');
  }
};

function applyConfig(cfg) {
  state.MCP_SERVER = cfg.MCP_SERVER || state.MCP_SERVER;
  state.AUTH_TOKEN = cfg.AUTH_TOKEN || state.AUTH_TOKEN;
  state.ORG_ID = cfg.ORG_ID || state.ORG_ID || cfg.orgId || '';
  state.CTX_ID = cfg.CTX_ID || state.CTX_ID || cfg.ctxId || '';
  renderConfig();
}

function loadConfig() {
  const raw = localStorage.getItem('mcp-harness-config');
  if (!raw) { log('No config in localStorage', 'info'); return; }
  try {
    applyConfig(JSON.parse(raw));
    log('Loaded config from localStorage', 'ok');
  } catch (e) {
    log(`Failed to parse localStorage config: ${e.message}`, 'err');
  }
}

function saveConfig() {
  localStorage.setItem('mcp-harness-config', JSON.stringify({
    MCP_SERVER: state.MCP_SERVER,
    AUTH_TOKEN: state.AUTH_TOKEN,
    ORG_ID: state.ORG_ID,
    CTX_ID: state.CTX_ID
  }));
  log('Saved config to localStorage', 'ok');
}

function MCP_BASE() {
  return (state.MCP_SERVER || '').replace('/sse', '');
}

function bearerHeader() {
  return { Authorization: `Bearer ${state.AUTH_TOKEN}` };
}

function staticHeader(token) {
  return { Authorization: `Static ${token}` };
}

async function apiFetch(path, opts = {}) {
  const url = `${MCP_BASE()}${path}`;
  const headers = {
    ...(opts.headers || {}),
    ...(opts.body ? { 'Content-Type': 'application/json' } : {})
  };
  const res = await fetch(url, { method: opts.method || 'GET', headers, body: opts.body });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}

function log(msg, lvl = 'info') {
  const el = document.getElementById('log');
  const ts = new Date().toLocaleTimeString();
  el.textContent += `[${ts}] ${lvl.toUpperCase()} ${msg}\n`;
  el.scrollTop = el.scrollHeight;
}

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val || '';
}

function setPill(id, text, ok) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.style.background = ok ? '#d4edda' : '#fff';
  el.style.borderColor = ok ? '#c3e6cb' : '#e9ecef';
  el.style.color = ok ? '#155724' : '#495057';
}

/* Global SSE using Bearer */
async function connectGlobalSSE() {
  if (!state.MCP_SERVER || !state.AUTH_TOKEN) {
    log('Missing MCP_SERVER or AUTH_TOKEN', 'err');
    return;
  }
  if (state.globalReader) {
    log('Global SSE already connected', 'info');
    return;
  }
  const res = await fetch(state.MCP_SERVER, { headers: { Accept: 'text/event-stream', ...bearerHeader(), 'Cache-Control': 'no-cache' } });
  if (!res.ok) throw new Error(`Global SSE failed: HTTP ${res.status}`);
  const reader = res.body.getReader();
  state.globalReader = reader;
  setPill('global-status', 'Global: Connected', true);
  log('Global SSE connected', 'ok');

  const decoder = new TextDecoder();
  let buffer = '';
  (function pump() {
    reader.read().then(({ done, value }) => {
      if (done) {
        state.globalReader = null;
        setPill('global-status', 'Global: Disconnected', false);
        log('Global SSE closed', 'info');
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n'); buffer = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6);
          if (data.includes('/messages?sessionId=')) {
            const m = data.match(/\/messages\?sessionId=([^"\s]+)/);
            if (m) {
              state.globalSessionId = m[1];
              setText('kv-global-session', state.globalSessionId);
              log(`Global sessionId: ${state.globalSessionId}`, 'ok');
            }
          } else {
            log(`SSE: ${data}`, 'info');
          }
        }
      }
      pump();
    }).catch(e => {
      state.globalReader = null;
      setPill('global-status', 'Global: Error', false);
      log(`Global SSE error: ${e.message}`, 'err');
    });
  })();
}

async function disconnectGlobal() {
  if (state.globalReader) {
    try { await state.globalReader.cancel(); } catch {}
    state.globalReader = null;
  }
  setPill('global-status', 'Global: Disconnected', false);
  log('Global SSE disconnected', 'info');
}

async function sendGlobalToolsList() {
  if (!state.globalSessionId) { log('No global sessionId', 'err'); return; }
  const url = `${MCP_BASE()}/messages?sessionId=${state.globalSessionId}`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/list', params: {} });
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearerHeader() }, body });
  const txt = await res.text();
  log(`Global tools/list -> ${res.status} ${txt}`, res.ok ? 'ok' : 'err');
}

/* Context REST + transition tool */
async function listContexts() {
  const data = await apiFetch('/ctx', { headers: bearerHeader() });
  log('GET /ctx -> ' + JSON.stringify(data), 'ok');
  return data;
}

async function getContext() {
  if (!state.CTX_ID) { log('CTX_ID not set', 'err'); return; }
  const data = await apiFetch(`/ctx/${state.CTX_ID}`, { headers: bearerHeader() });
  log(`GET /ctx/${state.CTX_ID} -> ` + JSON.stringify(data), 'ok');
  // Try to collect branch transport/token if present
  const sse = data?.Transports?.SSE || data?.transports?.sse || '';
  const token = data?.StaticToken || data?.staticToken || '';
  if (sse) setText('kv-branch-sse', sse);
  if (token) setText('kv-branch-static', token);
  return data;
}

async function transitionContext(phase) {
  if (!state.globalSessionId) { log('No global sessionId', 'err'); return; }
  const url = `${MCP_BASE()}/messages?sessionId=${state.globalSessionId}`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: 'transition_context', arguments: { Phase: phase } } });
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearerHeader() }, body });
  const txt = await res.text();
  log(`transition_context ${phase} -> ${res.status} ${txt}`, res.ok ? 'ok' : 'err');
}

/* Branch REST */
async function createBranch() {
  if (!state.CTX_ID) { log('CTX_ID not set', 'err'); return; }
  const data = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
  log('POST create branch -> ' + JSON.stringify(data), 'ok');
  // Guess id from response if present
  const id = data?.ID || data?.Id || data?.id || data?.Branch?.ID || data?.branch?.id;
  if (id) { state.branch.id = String(id); setText('kv-branch-id', state.branch.id); }
}

async function listBranches() {
  if (!state.CTX_ID) { log('CTX_ID not set', 'err'); return; }
  const data = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
  log(`GET branches -> ${JSON.stringify(data)}`, 'ok');
  // Try to pick a branch id if not set
  const arr = Array.isArray(data) ? data : (data?.Data || []);
  const first = Array.isArray(arr) && arr.find(b => (b?.ID || b?.Id || b?.id));
  if (first && !state.branch.id) {
    state.branch.id = String(first.ID || first.Id || first.id);
    setText('kv-branch-id', state.branch.id);
  }
}

async function patchBranchPhase(phase) {
  if (!state.CTX_ID || !state.branch.id) { log('CTX_ID or branchId missing', 'err'); return; }
  const data = await apiFetch(`/ctx/${state.CTX_ID}/branch/${state.branch.id}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: phase }) });
  log(`PATCH branch ${state.branch.id} -> ${phase} :: ${JSON.stringify(data)}`, 'ok');
}

/* Branch SSE using Static */
async function connectBranchSSE() {
  const ssePath = document.getElementById('kv-branch-sse').textContent.trim();
  const token = document.getElementById('kv-branch-static').textContent.trim();
  if (!ssePath || !token) { log('Missing branch SSE path or Static token. Promote a branch and refresh context details.', 'err'); return; }
  const url = `${MCP_BASE()}${ssePath}`;
  const res = await fetch(url, { headers: { Accept: 'text/event-stream', ...staticHeader(token), 'Cache-Control': 'no-cache' } });
  if (!res.ok) throw new Error(`Branch SSE failed: HTTP ${res.status}`);
  const reader = res.body.getReader();
  state.branch.reader = reader;
  setPill('branch-status', 'Branch: Connected', true);
  log('Branch SSE connected', 'ok');

  const decoder = new TextDecoder();
  let buffer = '';
  (function pump() {
    reader.read().then(({ done, value }) => {
      if (done) {
        state.branch.reader = null;
        setPill('branch-status', 'Branch: Disconnected', false);
        log('Branch SSE closed', 'info');
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n'); buffer = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6);
          if (data.includes('/messages?sessionId=')) {
            const m = data.match(/\/messages\?sessionId=([^"\s]+)/);
            if (m) {
              state.branch.sessionId = m[1];
              setText('kv-branch-session', state.branch.sessionId);
              log(`Branch sessionId: ${state.branch.sessionId}`, 'ok');
            }
          } else {
            log(`Branch SSE: ${data}`, 'info');
          }
        }
      }
      pump();
    }).catch(e => {
      state.branch.reader = null;
      setPill('branch-status', 'Branch: Error', false);
      log(`Branch SSE error: ${e.message}`, 'err');
    });
  })();
}

async function disconnectBranch() {
  if (state.branch.reader) {
    try { await state.branch.reader.cancel(); } catch {}
    state.branch.reader = null;
  }
  setPill('branch-status', 'Branch: Disconnected', false);
  log('Branch SSE disconnected', 'info');
}

async function sendBranchToolsList() {
  if (!state.branch.sessionId) { log('No branch sessionId', 'err'); return; }
  const url = `${MCP_BASE()}/messages?sessionId=${state.branch.sessionId}`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/list', params: {} });
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...staticHeader(document.getElementById('kv-branch-static').textContent.trim()) }, body });
  const txt = await res.text();
  log(`Branch tools/list -> ${res.status} ${txt}`, res.ok ? 'ok' : 'err');
}

/* UI wiring */
function renderConfig() {
  setText('kv-mcp', state.MCP_SERVER);
  setText('kv-org', state.ORG_ID);
  setText('kv-ctx', state.CTX_ID);
  setText('kv-auth', state.AUTH_TOKEN ? '••••••' : '');
}

function promptConfig() {
  const example = {
    MCP_SERVER: "https://host/sse",
    AUTH_TOKEN: "your_bearer_token",
    ORG_ID: "01",
    CTX_ID: ""
  };
  const input = prompt('Paste config JSON', JSON.stringify(example, null, 2));
  if (!input) return;
  try {
    const cfg = JSON.parse(input);
    applyConfig(cfg);
    saveConfig();
  } catch (e) {
    log(`Invalid JSON: ${e.message}`, 'err');
  }
}

window.addEventListener('DOMContentLoaded', () => {
  renderConfig();

  document.getElementById('btn-set-config').onclick = promptConfig;
  document.getElementById('btn-load-config').onclick = loadConfig;
  document.getElementById('btn-save-config').onclick = saveConfig;

  document.getElementById('btn-connect-global').onclick = () => connectGlobalSSE().catch(e => log(e.message, 'err'));
  document.getElementById('btn-disconnect-global').onclick = () => disconnectGlobal();

  document.getElementById('btn-tools-list').onclick = () => sendGlobalToolsList().catch(e => log(e.message, 'err'));

  document.getElementById('btn-list-contexts').onclick = () => listContexts().catch(e => log(e.message, 'err'));
  document.getElementById('btn-get-context').onclick = () => getContext().catch(e => log(e.message, 'err'));
  document.getElementById('btn-transition-eval').onclick = () => transitionContext('evaluation').catch(e => log(e.message, 'err'));
  document.getElementById('btn-transition-deploy').onclick = () => transitionContext('deployment').catch(e => log(e.message, 'err'));

  document.getElementById('btn-create-branch').onclick = () => createBranch().catch(e => log(e.message, 'err'));
  document.getElementById('btn-list-branches').onclick = () => listBranches().catch(e => log(e.message, 'err'));
  document.getElementById('btn-branch-eval').onclick = () => patchBranchPhase('evaluation').catch(e => log(e.message, 'err'));
  document.getElementById('btn-branch-deploy').onclick = () => patchBranchPhase('deployment').catch(e => log(e.message, 'err'));

  document.getElementById('btn-connect-branch').onclick = () => connectBranchSSE().catch(e => log(e.message, 'err'));
  document.getElementById('btn-disconnect-branch').onclick = () => disconnectBranch();
  document.getElementById('btn-branch-tools').onclick = () => sendBranchToolsList().catch(e => log(e.message, 'err'));
});
