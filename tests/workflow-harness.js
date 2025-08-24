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
  FM_DOMAIN: '',
  FM_USERNAME: '',
  FM_PASSWORD: '',
  FM_DATABASE: '',
  globalSessionId: '',
  globalReader: null,
  branch: {
    id: '',
    ssePath: '',
    staticToken: '',
    sessionId: '',
    reader: null
  },
  context: {
    ssePath: '',
    staticToken: '',
    sessionId: '',
    reader: null
  },
  branchSessions: {},
  globalEvents: []
};

const harnessEvents = [];
function record(step, status, data = null) {
  harnessEvents.push({ ts: new Date().toISOString(), step, status, data });
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(condOrAsyncFn, { timeout = 20000, interval = 300 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const v = await condOrAsyncFn();
      if (v) return true;
    } catch {
      // ignore and continue polling
    }
    await sleep(interval);
  }
  return false;
}

const pendingToolCalls = new Map();
/** Call a tool via global SSE and resolve when its JSON-RPC result arrives on SSE */
async function callToolAndWait(toolName, args = {}, { timeout = 20000 } = {}) {
  if (!state.globalSessionId) throw new Error('No global sessionId');
  const id = Date.now();
  const url = `${MCP_BASE()}/messages?sessionId=${state.globalSessionId}`;
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: toolName, arguments: args }
  });

  let timeoutId;
  const p = new Promise((resolve, reject) => {
    timeoutId = setTimeout(() => {
      pendingToolCalls.delete(id);
      reject(new Error(`${toolName} timed out`));
    }, timeout);
    pendingToolCalls.set(id, (payload) => {
      clearTimeout(timeoutId);
      resolve(payload);
    });
  });

  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearerHeader() }, body });
  const txt = await res.text();
  log(`tools/call ${toolName} -> ${res.status} ${txt}`, res.ok ? 'ok' : 'err');
  return p;
}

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

  // Map FileMaker connection details (used by preflight/add_connection)
  // SERVER may include protocol; strip it for Domain
  let domain = cfg.SERVER || cfg.Server || cfg.DOMAIN || cfg.Domain || state.FM_DOMAIN || '';
  if (domain) {
    domain = String(domain).replace(/^https?:\/\//, '').replace(/\/+$/, '');
    state.FM_DOMAIN = domain;
  }
  state.FM_USERNAME = cfg.USERNAME || cfg.Username || state.FM_USERNAME || '';
  state.FM_PASSWORD = cfg.PASSWORD || cfg.Password || state.FM_PASSWORD || '';
  state.FM_DATABASE = cfg.DATABASE || cfg.Database || state.FM_DATABASE || '';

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
    CTX_ID: state.CTX_ID,
    SERVER: state.FM_DOMAIN,
    USERNAME: state.FM_USERNAME,
    PASSWORD: state.FM_PASSWORD,
    DATABASE: state.FM_DATABASE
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

/* Branch helpers: single-branch environments */
function normalizePhaseStr(p) {
  return (p || '').toString().toLowerCase();
}

async function listBranchesNormSimple() {
  if (!state.CTX_ID) throw new Error('CTX_ID not set');
  const data = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
  const arr = Array.isArray(data) ? data : (data?.Data || []);
  const items = Array.isArray(arr) ? arr : [];
  return items.map(b => ({
    id: String(b?.ID || b?.Id || b?.id || ''),
    phase: normalizePhaseStr(b?.Phase || b?.phase || '')
  })).filter(x => x.id);
}

async function getOrCreateSingleBranchId() {
  const items = await listBranchesNormSimple();
  if (items.length > 0) return items[0].id;
  // Create, then re-list to get authoritative ID
  const created = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
  let id = created?.ID || created?.Id || created?.id || created?.Branch?.ID || created?.branch?.id || '';
  if (!id) {
    await sleep(600);
    const items2 = await listBranchesNormSimple();
    id = items2[0]?.id || '';
  }
  if (!id) throw new Error('Failed to create or detect branch ID');
  return String(id);
}

async function ensureBranchPhase(branchId, desiredPhase) {
  const target = normalizePhaseStr(desiredPhase);
  if (!target) throw new Error('Invalid desired phase');
  // Read current
  let current = '';
  try {
    const items = await listBranchesNormSimple();
    current = items.find(b => b.id === branchId)?.phase || '';
  } catch {}
  if (current === target) {
    record('ensure_phase_skip', 'skip', { branchId, phase: target });
    return { skipped: true };
  }
  // Small backoff to avoid race after creation
  await sleep(500);
  try {
    await apiFetch(`/ctx/${state.CTX_ID}/branch/${branchId}`, {
      method: 'PATCH',
      headers: bearerHeader(),
      body: JSON.stringify({ Phase: desiredPhase })
    });
    return { updated: true };
  } catch (e) {
    const msg = (e && e.message ? e.message : '').toLowerCase();
    if (msg.includes('http 400') && msg.includes('already in requested phase')) {
      // Treat as no-op
      record('ensure_phase_already', 'ok', { branchId, phase: desiredPhase });
      return { already: true };
    }
    throw e;
  }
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

// Global error logging into harness log to catch runtime issues that break buttons
window.addEventListener('error', (e) => {
  try { log(`JS Error: ${e.message} at ${e.filename}:${e.lineno}`, 'err'); } catch {}
});
window.addEventListener('unhandledrejection', (e) => {
  try {
    const msg = e?.reason?.message || e?.reason || 'unknown';
    log(`Unhandled rejection: ${msg}`, 'err');
  } catch {}
});

/* Global fetch logger — surface 4xx/5xx with URL and body to the harness log */
if (!window.__mcpHarnessFetchWrapped) {
  const __origFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    try {
      const res = await __origFetch(input, init);
      if (!res.ok) {
        let body = '';
        try { body = await res.clone().text(); } catch {}
        log(`[NET] ${method} ${url} -> HTTP ${res.status} ${body}`, 'err');
      } else if (/\/(sse|branch\/[^/]+\/sse)$/.test(url)) {
        log(`[NET] SSE open OK: ${url}`, 'ok');
      }
      return res;
    } catch (e) {
      log(`[NET] ${method} ${url} fetch error: ${e.message}`, 'err');
      throw e;
    }
  };
  window.__mcpHarnessFetchWrapped = true;
}

/* Helper to avoid logging noisy SSE keepalives/heartbeats */
function shouldLogSSE(data) {
  const t = (data || '').trim();
  if (!t) return false;
  // Common heartbeat payloads
  if (t === 'ping' || t === 'keepalive' || t === 'heartbeat' || t === '{}') return false;
  try {
    const j = JSON.parse(t);
    if (j && (j.type === 'ping' || j.event === 'ping' || j.heartbeat === true)) return false;
  } catch {
    // not JSON, keep going
  }
  return true;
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
            let handled = false;
            try {
              const obj = JSON.parse(data);
              if (obj && Object.prototype.hasOwnProperty.call(obj, 'id') && pendingToolCalls.has(obj.id)) {
                const resolver = pendingToolCalls.get(obj.id);
                pendingToolCalls.delete(obj.id);
                resolver(obj);
                handled = true;
              } else {
                // Capture non-tools/call JSON events (e.g., tools/list) for later predicates
                state.globalEvents.push(obj);
              }
            } catch {}
            if (!handled && shouldLogSSE(data)) { log(`SSE: ${data}`, 'info'); }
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

/* Context selection (modal) */
async function listContextsNormalized() {
  const data = await apiFetch('/ctx', { headers: bearerHeader() });
  const raw = Array.isArray(data) ? data : (data?.Data || []);
  const items = Array.isArray(raw) ? raw : [];
  const mapped = items.map(it => {
    const id = it?.ID || it?.Id || it?.id || '';
    const name = it?.Name || it?.name || '';
    return id ? { id: String(id), name: String(name || '') } : null;
  }).filter(Boolean);
  // de-dupe by id
  const seen = new Set();
  return mapped.filter(x => (seen.has(x.id) ? false : (seen.add(x.id), true)));
}

function openHarnessContextSelectModal(contexts) {
  // remove existing
  closeHarnessContextSelectModal();

  const overlay = document.createElement('div');
  overlay.id = 'harness-context-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:10000;display:flex;align-items:center;justify-content:center;';

  const card = document.createElement('div');
  card.style.cssText = 'background:#fff;border:1px solid #e9ecef;border-radius:8px;padding:16px;width:min(480px,90vw);max-height:80vh;overflow:auto;box-shadow:0 4px 20px rgba(0,0,0,0.2);';
  card.innerHTML = `
    <h3 style="margin:0 0 8px 0;color:#495057;">Select Context</h3>
    <p style="margin:0 0 12px 0;color:#6c757d;font-size:12px;">Choose a Context ID to set CTX_ID for subsequent actions.</p>
    <label style="display:block;font-size:12px;font-weight:600;margin:0 0 4px;">Context</label>
    <select id="hctx-select" style="width:100%;margin-bottom:12px;"></select>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px;">
      <button id="hctx-cancel" class="secondary" type="button" style="background:#6c757d;border:1px solid #6c757d;color:#fff;padding:8px 12px;border-radius:4px;">Cancel</button>
      <button id="hctx-apply" type="button" style="background:#495057;border:1px solid #495057;color:#fff;padding:8px 12px;border-radius:4px;">Set Context</button>
    </div>
  `;

  overlay.appendChild(card);
  document.body.appendChild(overlay);

  const selectEl = card.querySelector('#hctx-select');
  contexts.forEach(({ id, name }) => {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = name && name !== id ? `${id} — ${name}` : id;
    selectEl.appendChild(opt);
  });
  // preselect current CTX_ID if present
  if (state.CTX_ID) {
    selectEl.value = state.CTX_ID;
  }

  card.querySelector('#hctx-cancel').onclick = () => closeHarnessContextSelectModal();
  card.querySelector('#hctx-apply').onclick = () => {
    const val = selectEl.value;
    if (val) {
      state.CTX_ID = val;
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
      log(`CTX_ID set to ${state.CTX_ID}`, 'ok');
    }
    closeHarnessContextSelectModal();
  };

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeHarnessContextSelectModal();
  });
  document.addEventListener('keydown', function onKey(e) {
    if (e.key === 'Escape') {
      document.removeEventListener('keydown', onKey);
      closeHarnessContextSelectModal();
    }
  });
}

function closeHarnessContextSelectModal() {
  const el = document.getElementById('harness-context-overlay');
  if (el) el.remove();
}

async function transitionContext(phase) {
  if (!state.CTX_ID) { log('CTX_ID not set', 'err'); return; }
  const desired = (phase || '').toString().toLowerCase();
  if (desired === 'deployment') {
    try {
      await apiFetch(`/ctx/${state.CTX_ID}`, {
        method: 'PATCH',
        headers: bearerHeader(),
        body: JSON.stringify({ Phase: 'deployment' })
      });
      log('REST PATCH context -> deployment OK', 'ok');
    } catch (e) {
      log(`REST PATCH context -> deployment failed: ${e.message}`, 'err');
      throw e;
    }
  } else {
    if (!state.globalSessionId) { log('No global sessionId', 'err'); return; }
    const url = `${MCP_BASE()}/messages?sessionId=${state.globalSessionId}`;
    const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: 'transition_context', arguments: { Phase: phase } } });
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearerHeader() }, body });
    const txt = await res.text();
    log(`transition_context ${phase} -> ${res.status} ${txt}`, res.ok ? 'ok' : 'err');
  }
}

/* Branch REST */
async function createBranch() {
  if (!state.CTX_ID) { log('CTX_ID not set', 'err'); return; }
  const data = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
  log('POST create branch -> ' + JSON.stringify(data), 'ok');
  // Guess id from response if present
  const id = data?.ID || data?.Id || data?.id || data?.Branch?.ID || data?.branch?.id;
  if (id) { state.branch.id = String(id); setText('kv-branch-id', state.branch.id); }
  // Prefer branch-scoped SSE path and Static token from the creation response if present
  try {
    const branchSse = data?.Transports?.SSE || data?.transports?.sse || '';
    const staticToken = data?.StaticToken || data?.staticToken || '';
    if (branchSse) {
      state.branch.ssePath = branchSse;
      setText('kv-branch-sse', branchSse);
      log(`Captured branch SSE path from create response: ${branchSse}`, 'ok');
    }
    if (staticToken) {
      state.branch.staticToken = staticToken;
      setText('kv-branch-static', staticToken);
      log(`Captured Static token from create response`, 'ok');
    }
  } catch {}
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
  // Capture branch path and token if present from PATCH response
  try {
    const branchSse = data?.Transports?.SSE || data?.transports?.sse || '';
    const staticToken = data?.StaticToken || data?.staticToken || '';
    if (branchSse) {
      state.branch.ssePath = branchSse;
      setText('kv-branch-sse', branchSse);
    }
    if (staticToken) {
      state.branch.staticToken = staticToken;
      setText('kv-branch-static', staticToken);
    }
  } catch {}
}

/* Context SSE using Static (after context transitions off implementation) */
async function connectContextSSE(ssePath, token) {
  const path = (ssePath || '').trim();
  const staticToken = (token || '').trim();
  if (!path || !staticToken) {
    log('Missing context SSE path or Static token. Transition context to evaluation/deployment and fetch details.', 'err');
    return;
  }
  const url = `${MCP_BASE()}${path}`;
  log(`Connecting Context SSE at ${path}`, 'info');
  const res = await fetch(url, { headers: { Accept: 'text/event-stream', ...staticHeader(staticToken), 'Cache-Control': 'no-cache' } });
  let body = '';
  if (!res.ok) {
    try { body = await res.text(); } catch {}
    throw new Error(`Context SSE failed: HTTP ${res.status} ${body}`);
  }
  const reader = res.body.getReader();
  state.context.reader = reader;
  state.context.ssePath = path;
  state.context.staticToken = staticToken;
  log('Context SSE connected (Static)', 'ok');

  const decoder = new TextDecoder();
  let buffer = '';
  (function pump() {
    reader.read().then(({ done, value }) => {
      if (done) {
        state.context.reader = null;
        log('Context SSE closed', 'info');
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
              state.context.sessionId = m[1];
              log(`Context sessionId: ${state.context.sessionId}`, 'ok');
            }
          } else {
            if (shouldLogSSE(data)) { log(`Context SSE: ${data}`, 'info'); }
          }
        }
      }
      pump();
    }).catch(e => {
      state.context.reader = null;
      log(`Context SSE error: ${e.message}`, 'err');
    });
  })();
}

/* Branch SSE using Static */
async function connectBranchSSE(authMode = 'bearer', opts = {}) {
  const ssePathFromUI = (document.getElementById('kv-branch-sse').textContent || '').trim();
  const staticToken = (document.getElementById('kv-branch-static').textContent || '').trim();
  const useBearer = true;

  // Reset any previous branch session/reader before attempting a new connection
  try {
    if (state.branch.reader) {
      await state.branch.reader.cancel();
    }
  } catch {}
  state.branch.reader = null;
  state.branch.sessionId = '';
  setText('kv-branch-session', '');
  log(`Reset branch session state before connect (${useBearer ? 'Bearer' : 'Static'})`, 'info');

  // Static mode disabled for developer harness; always use Bearer
  if (useBearer && !state.AUTH_TOKEN) {
    log('Missing Bearer token in config', 'err');
    return;
  }

  // Build candidate SSE paths: prefer branch-level path
  const candidates = [];
  if (state.branch?.ssePath) candidates.push(state.branch.ssePath);
  if (ssePathFromUI) candidates.push(ssePathFromUI);
  const computedBranch = (state.ORG_ID && state.CTX_ID && state.branch?.id)
    ? `/org/${state.ORG_ID}/ctx/${state.CTX_ID}/branch/${state.branch.id}/sse` : '';
  if (computedBranch) candidates.push(computedBranch);
  // De-duplicate and filter invalid/undefined-path candidates
  const uniqueCandidates = [...new Set(candidates.filter(p => p && !p.includes('/org/undefined/')))];
  // Intentionally avoid context-level SSE candidates to prevent diverging contexts

  let connected = false;
  let lastStatus = 0;
  let res, reader;

  // Retry across candidates with simple backoff to allow server-side readiness
  const maxAttempts = Number.isFinite(opts.maxAttempts) ? opts.maxAttempts : 10;
  for (let attempt = 1; attempt <= maxAttempts && !connected; attempt++) {
    for (const p of uniqueCandidates) {
      try {
        const url = `${MCP_BASE()}${p}`;
        log(`Attempting Branch SSE (${useBearer ? 'Bearer' : 'Static'}) at ${p}`, 'info');
        const headers = useBearer
          ? { Accept: 'text/event-stream', ...bearerHeader(), 'Cache-Control': 'no-cache' }
          : { Accept: 'text/event-stream', ...staticHeader(staticToken), 'Cache-Control': 'no-cache' };
        res = await fetch(url, { headers });
        lastStatus = res.status;
        if (!res.ok) {
          let body = '';
          try { body = await res.text(); } catch {}
          log(`Branch SSE attempt failed (${useBearer ? 'Bearer' : 'Static'}) at ${p}: HTTP ${res.status} ${body}`, 'err');
          continue;
        }
        // Success
        connected = true;
        setText('kv-branch-sse', p);
        reader = res.body.getReader();
        break;
      } catch (e) {
        log(`Branch SSE attempt error (${useBearer ? 'Bearer' : 'Static'}) for candidate: ${p} :: ${e.message}`, 'err');
        continue;
      }
    }
    if (!connected && attempt < maxAttempts) {
      const delay = attempt * 1000;
      log(`Retrying branch SSE (${useBearer ? 'Bearer' : 'Static'}) in ${delay}ms (attempt ${attempt}/${maxAttempts})`, 'info');
      await sleep(delay);
    }
  }

  if (!connected) {
    throw new Error(`Branch SSE failed: HTTP ${lastStatus || 'unknown'}`);
  }

  state.branch.reader = reader;
  state.branch.authMode = useBearer ? 'bearer' : 'static';
  setPill('branch-status', 'Branch: Connected', true);
  log(`Branch SSE connected with ${useBearer ? 'Bearer' : 'Static'}`, 'ok');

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
              log(`Branch sessionId (${useBearer ? 'Bearer' : 'Static'}): ${state.branch.sessionId}`, 'ok');
            }
          } else {
            if (shouldLogSSE(data)) { log(`Branch SSE: ${data}`, 'info'); }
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
  log(`Branch tools/list (Static) -> ${res.status} ${txt}`, res.ok ? 'ok' : 'err');
}

async function sendBranchToolsListBearer() {
  if (!state.branch.sessionId) { log('No branch sessionId', 'err'); return; }
  const url = `${MCP_BASE()}/messages?sessionId=${state.branch.sessionId}`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/list', params: {} });
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearerHeader() }, body });
    const txt = await res.text();
    log(`Branch tools/list (Bearer) -> ${res.status} ${txt}`, res.ok ? 'ok' : 'err');
  } catch (e) {
    log(`Branch tools/list (Bearer) fetch error: ${e.message}`, 'err');
  }
}

/* Multi-branch helpers (parallel branch sessions) */
async function connectBranchSSEForId(branchId, { maxAttempts = 5 } = {}) {
  if (!state.ORG_ID || !state.CTX_ID) {
    throw new Error('Missing ORG_ID or CTX_ID in config');
  }
  if (!branchId) {
    throw new Error('connectBranchSSEForId: branchId is required');
  }

  // Initialize session bucket
  state.branchSessions[branchId] = state.branchSessions[branchId] || {
    ssePath: '',
    sessionId: '',
    reader: null,
    seen: { toolsList: 0, jsonCount: 0 },
    events: []
  };

  const s = state.branchSessions[branchId];
  const candidate = `/org/${state.ORG_ID}/ctx/${state.CTX_ID}/branch/${branchId}/sse`;

  let connected = false;
  let lastStatus = 0;
  let res, reader;

  for (let attempt = 1; attempt <= maxAttempts && !connected; attempt++) {
    try {
      const url = `${MCP_BASE()}${candidate}`;
      log(`Connecting Branch ${branchId} SSE (Bearer) attempt ${attempt}/${maxAttempts} at ${candidate}`, 'info');
      res = await fetch(url, { headers: { Accept: 'text/event-stream', ...bearerHeader(), 'Cache-Control': 'no-cache' } });
      lastStatus = res.status;
      if (!res.ok) {
        let body = '';
        try { body = await res.text(); } catch {}
        log(`Branch ${branchId} SSE failed: HTTP ${res.status} ${body}`, 'err');
      } else {
        connected = true;
        reader = res.body.getReader();
        s.ssePath = candidate;
        break;
      }
    } catch (e) {
      log(`Branch ${branchId} SSE error: ${e.message}`, 'err');
    }
    if (!connected && attempt < maxAttempts) {
      await new Promise(r => setTimeout(r, attempt * 600));
    }
  }

  if (!connected) {
    throw new Error(`Branch ${branchId} SSE failed: HTTP ${lastStatus || 'unknown'}`);
  }

  const decoder = new TextDecoder();
  let buffer = '';
  (function pump() {
    reader.read().then(({ done, value }) => {
      if (done) {
        s.reader = null;
        log(`Branch ${branchId} SSE closed`, 'info');
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n'); buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6);
        if (data.includes('/messages?sessionId=')) {
          const m = data.match(/\/messages\?sessionId=([^"\s]+)/);
          if (m) {
            s.sessionId = m[1];
            log(`Branch ${branchId} sessionId: ${s.sessionId}`, 'ok');
          }
        } else {
          try {
            const obj = JSON.parse(data);
            s.seen.jsonCount++;
            s.events.push(obj);
            // Count tools/list results by simple signature
            if (obj?.result?.tools || (obj?.result?.content && Array.isArray(obj.result.content))) {
              s.seen.toolsList++;
            }
          } catch {
            // ignore non-JSON lines
          }
        }
      }
      pump();
    }).catch(e => {
      s.reader = null;
      log(`Branch ${branchId} SSE read error: ${e.message}`, 'err');
    });
  })();

  s.reader = reader;
  return true;
}

async function disconnectBranchSession(branchId) {
  const s = state.branchSessions?.[branchId];
  if (s?.reader) {
    try { await s.reader.cancel(); } catch {}
    s.reader = null;
  }
}

async function sendToolsListForBranch(branchId) {
  const s = state.branchSessions?.[branchId];
  if (!s?.sessionId) throw new Error(`No sessionId for branch ${branchId}`);
  const url = `${MCP_BASE()}/messages?sessionId=${s.sessionId}`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/list', params: {} });
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearerHeader() }, body });
  const txt = await res.text();
  log(`Branch ${branchId} tools/list -> ${res.status} ${txt}`, res.ok ? 'ok' : 'err');
  return res.ok;
}

async function sendBranchToolCallForBranch(branchId, toolName, args = {}) {
  const s = state.branchSessions?.[branchId];
  if (!s?.sessionId) throw new Error(`No sessionId for branch ${branchId}`);
  const url = `${MCP_BASE()}/messages?sessionId=${s.sessionId}`;
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: Date.now(),
    method: 'tools/call',
    params: { name: toolName, arguments: args }
  });
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearerHeader() }, body });
  const txt = await res.text();
  log(`Branch ${branchId} tools/call ${toolName} -> ${res.status} ${txt}`, res.ok ? 'ok' : 'err');
  return res.ok;
}

/* Automation: Run full workflow end-to-end and download log */
let workflowRunning = false;
async function runFullWorkflow() {
  if (workflowRunning) { log('Workflow already running', 'info'); return; }
  workflowRunning = true;
  const runBtn = document.getElementById('btn-run-workflow');
  if (runBtn) runBtn.disabled = true;
  try {
    log('Starting full workflow…', 'info'); record('start', 'ok');

    // Ensure config
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');

    // 1) Connect global SSE and wait for sessionId
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000, interval: 300 });
    if (!gotGlobal) throw new Error('Global sessionId not received');
    record('global_sse', 'ok', { sessionId: state.globalSessionId });

    // 2) Select a context if CTX_ID is not set
    if (!state.CTX_ID) {
      const ctxList = await listContexts();
      const raw = Array.isArray(ctxList) ? ctxList : (ctxList?.Data || []);
      const ids = (raw || []).map(c => c?.ID || c?.Id || c?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');

      // Prefer implementation, else evaluation, else deployment, else first
      let picked = null;
      for (const id of ids) {
        try {
          const d = await apiFetch(`/ctx/${id}`, { headers: bearerHeader() });
          const ph = (d?.Phase || d?.phase || '').toString().toLowerCase();
          if (ph === 'implementation') { picked = id; break; }
          if (!picked && ph === 'evaluation') picked = id;
          if (!picked && ph === 'deployment') picked = id;
        } catch (e) {
          // ignore this id
        }
      }
      state.CTX_ID = String(picked || ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
      log(`CTX_ID selected: ${state.CTX_ID}`, 'ok'); record('select_context', 'ok', { ctxId: state.CTX_ID });
    }

    // 3) Get context details; transition to deployment if needed
    let ctx = await getContext();
    let phase = (ctx?.Phase || ctx?.phase || '').toString().toLowerCase();
    if (phase !== 'deployment') {
      log(`Transition context to deployment from ${phase || 'unknown'}`, 'info');
      await transitionContext('evaluation'); // safe no-op if already beyond
      await sleep(500);
      await transitionContext('deployment');

      const becameDeployed = await waitFor(async () => {
        const d = await getContext();
        const p = (d?.Phase || d?.phase || '').toString().toLowerCase();
        return p === 'deployment';
      }, { timeout: 30000, interval: 800 });

      if (!becameDeployed) throw new Error('Context did not reach deployment');
      record('context_to_deployment', 'ok');
    } else {
      record('context_already_deployment', 'ok');
    }

    // 4) Create a branch
    await createBranch();
    await sleep(600);
    await listBranches();
    if (!state.branch.id) throw new Error('Branch ID not detected after creation');
    record('branch_created', 'ok', { branchId: state.branch.id });

    // 5) Promote branch to evaluation and fetch transport/token from context
    await patchBranchPhase('evaluation');
    await sleep(1000);

    ctx = await getContext();
    let ssePath = ctx?.Transports?.SSE || ctx?.transports?.sse || '';
    let staticToken = ctx?.StaticToken || ctx?.staticToken || '';

    if (!ssePath) {
      log('Transports.SSE not present yet; retrying…', 'info');
      await sleep(1500);
      ctx = await getContext();
      ssePath = ctx?.Transports?.SSE || ctx?.transports?.sse || '';
      staticToken = ctx?.StaticToken || ctx?.staticToken || '';
    }

    // Prefer branch-level SSE first; compute from org/ctx/branch if needed; ignore undefined org paths
    let chosenSse = state.branch?.ssePath || '';
    if (!chosenSse) {
      chosenSse = (ssePath && ssePath.includes('/branch/')) ? ssePath : '';
    }
    const computedBranchPath = (state.ORG_ID && state.CTX_ID && state.branch?.id)
      ? `/org/${state.ORG_ID}/ctx/${state.CTX_ID}/branch/${state.branch.id}/sse` : '';
    if (!chosenSse || chosenSse.includes('/org/undefined/')) {
      if (computedBranchPath) chosenSse = computedBranchPath;
    }
    if (chosenSse) setText('kv-branch-sse', chosenSse);
    if (staticToken) setText('kv-branch-static', staticToken);
    record('branch_eval_transport', chosenSse ? 'ok' : 'warn', { ssePath: chosenSse || null });

    // 6) Connect branch SSE with Bearer only (single attempt after 6s)
    if (chosenSse) {
      await sleep(6000); // allow server to provision branch route
      await disconnectGlobal(); // avoid base /sse diverging the context
      log('Connecting Branch SSE with Bearer…', 'info');
      await connectBranchSSE('bearer', { maxAttempts: 1 }); // single bearer attempt
      const gotBranch2 = await waitFor(() => !!state.branch.sessionId, { timeout: 8000, interval: 400 });
      if (!gotBranch2) throw new Error('Branch sessionId not received (Bearer)');
      record('branch_sse', 'ok', { mode: 'bearer', branchSessionId: state.branch.sessionId });
      await sendBranchToolsListBearer();
      record('branch_tools_list_bearer', 'ok');
      log('Finished branch SSE connect block', 'info');
    } else {
      record('branch_sse', 'skip', { reason: 'no_branch_sse_path' });
    }

    // 7) Optional probe for multiple deployments behavior
    try {
      await createBranch();
      await sleep(500);
      await listBranches();
      await patchBranchPhase('deployment');
      await sleep(800);
      await listBranches();
      record('multi_deploy_probe', 'ok');
    } catch (e) {
      record('multi_deploy_probe', 'warn', { error: e.message });
    }

    log('Full workflow completed', 'ok'); record('done', 'ok');

    // Auto-save the workflow log to localStorage for later download/sharing
    const payload = {
      at: new Date().toISOString(),
      config: { MCP_SERVER: state.MCP_SERVER, ORG_ID: state.ORG_ID, CTX_ID: state.CTX_ID },
      events: harnessEvents
    };
    try {
      localStorage.setItem('mcp-harness-last-run', JSON.stringify(payload));
      log('Saved workflow log to localStorage (mcp-harness-last-run)', 'ok');
    } catch (e) {
      log(`Failed to save workflow log to localStorage: ${e.message}`, 'err');
    }
  } catch (e) {
    log(`Workflow error: ${e.message}`, 'err'); record('error', 'err', { message: e.message });
  } finally {
    // Proactively disconnect branch and global SSE to avoid post-run network errors in the console
    try { await disconnectBranch(); } catch {}
    try { await disconnectGlobal(); } catch {}
    workflowRunning = false;
    const runBtn2 = document.getElementById('btn-run-workflow');
    if (runBtn2) runBtn2.disabled = false;
  }
}

/* Ground-up automation: purge -> preflight -> add_connection -> promote -> branch -> evaluate -> connect branch SSE -> demote -> edit -> re-promote */
async function purgeAllContexts() {
  const ctxList = await listContexts();
  const raw = Array.isArray(ctxList) ? ctxList : (ctxList?.Data || []);
  const items = Array.isArray(raw) ? raw : [];
  const ids = items.map(c => c?.ID || c?.Id || c?.id).filter(Boolean);
  const deletable = Array.from(new Set(ids));
  for (const id of deletable) {
    try {
      await apiFetch(`/ctx/${id}`, {
        method: 'DELETE',
        headers: { ...bearerHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ Stage: 'implementation' })
      });
      log(`DELETE /ctx/${id} -> ok`, 'ok');
      record('delete_context', 'ok', { ctxId: id });
    } catch (e) {
      log(`DELETE /ctx/${id} failed: ${e.message}`, 'err');
      record('delete_context', 'err', { ctxId: id, error: e.message });
    }
  }
  // Verify it's clear (except placeholder)
  const after = await listContexts();
  record('purge_verify', 'ok', { remaining: after });
}

async function runPreflight() {
  // Requires FM creds from config
  const domain = state.FM_DOMAIN || '';
  const username = state.FM_USERNAME || '';
  const password = state.FM_PASSWORD || '';
  if (!domain || !username || !password) {
    throw new Error('Missing FM Domain/Username/Password in config for preflight');
  }
  const res = await callToolAndWait('preflight_connection', { Domain: domain, Username: username, Password: password });
  record('preflight_connection', 'ok', res);
  return res;
}

async function addConnectionFromPreflight(dbName, scriptName = 'GetLayouts') {
  const domain = state.FM_DOMAIN || '';
  const username = state.FM_USERNAME || '';
  const password = state.FM_PASSWORD || '';
  if (!domain || !username || !password) throw new Error('Missing FM credentials');
  if (!dbName) throw new Error('No database selected for add_connection');

  const name = `harness-${Date.now()}`;
  const params = {
    Name: name,
    Domain: domain,
    Database: dbName,
    Username: username,
    Password: password,
    Scripts: [{ Name: scriptName }],
    Tables: []
  };
  const res = await callToolAndWait('add_connection', params);
  record('add_connection', 'ok', { params, res });
  return res;
}

let workflowGroundUpRunning = false;
async function runGroundUpWorkflow() {
  if (workflowGroundUpRunning) { log('Ground-up workflow already running', 'info'); return; }
  workflowGroundUpRunning = true;
  try {
    log('Starting ground-up workflow…', 'info'); record('ground_up_start', 'ok');

    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');

    // Global SSE
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000, interval: 300 });
    if (!gotGlobal) throw new Error('Global sessionId not received');
    record('global_sse', 'ok', { sessionId: state.globalSessionId });

    // Base SSE context selection check (if any implementation context exists)
    let baseSSESelectsImplementation = null;
    try {
      const ctxListForBase = await apiFetch('/ctx', { headers: bearerHeader() });
      const rawCtx = Array.isArray(ctxListForBase) ? ctxListForBase : (ctxListForBase?.Data || []);
      const itemsCtx = Array.isArray(rawCtx) ? rawCtx : [];
      const implItem = itemsCtx.find(c => ((c?.Phase || c?.phase || '').toString().toLowerCase() === 'implementation') && (c?.ID || c?.Id || c?.id));
      if (implItem) {
        const implId = String(implItem.ID || implItem.Id || implItem.id);
        const baseDetails = await callToolAndWait('get_context_details', {});
        let reportedCtxId = '';
        try {
          const text = baseDetails?.result?.content?.find(i => i.type === 'text')?.text || '';
          const obj = text ? JSON.parse(text) : null;
          reportedCtxId = String(obj?.ID || obj?.Id || obj?.id || '');
        } catch {}
        const matches = reportedCtxId && (reportedCtxId === implId);
        record('base_sse_context', 'ok', { implementationCtxId: implId, reportedCtxId, matches });
        baseSSESelectsImplementation = matches;
      } else {
        record('base_sse_context', 'skip', { reason: 'no_implementation_context' });
      }
    } catch (e) {
      record('base_sse_context', 'err', { error: e.message });
    }

    // Purge all contexts with IDs
    await purgeAllContexts();

    // Preflight and add one script tool
    const pf = await runPreflight();
    // Extract database list if present
    let dbName = state.FM_DATABASE || '';
    try {
      const content = pf?.result?.content;
      if (Array.isArray(content)) {
        const txt = content.find(i => i.type === 'text')?.text || '';
        const obj = txt ? JSON.parse(txt) : null;
        const dbs = obj?.Databases?.map(d => d.Name).filter(Boolean) || [];
        dbName = dbs.includes('Empowered_Agents_MCP') ? 'Empowered_Agents_MCP' : (dbs[0] || dbName);
      }
    } catch {}
    if (!dbName) throw new Error('No database discovered by preflight and none provided');

    await addConnectionFromPreflight(dbName, 'GetLayouts');

    // Pick a context
    const ctxList = await listContexts();
    const raw = Array.isArray(ctxList) ? ctxList : (ctxList?.Data || []);
    const ids = (raw || []).map(c => c?.ID || c?.Id || c?.id).filter(Boolean);
    if (!ids.length) throw new Error('No contexts found after add_connection');
    // Prefer implementation, then evaluation, then deployment
    let picked = null;
    for (const id of ids) {
      try {
        const d = await apiFetch(`/ctx/${id}`, { headers: bearerHeader() });
        const ph = (d?.Phase || d?.phase || '').toString().toLowerCase();
        if (ph === 'implementation') { picked = id; break; }
        if (!picked && ph === 'evaluation') picked = id;
        if (!picked && ph === 'deployment') picked = id;
      } catch {}
    }
    state.CTX_ID = String(picked || ids[0]);
    setText('kv-ctx', state.CTX_ID);
    saveConfig();
    record('ctx_selected', 'ok', { ctxId: state.CTX_ID });

    // Ensure deployment
    let ctx = await getContext();
    let phase = (ctx?.Phase || ctx?.phase || '').toString().toLowerCase();
    if (phase !== 'deployment') {
      await transitionContext('evaluation');
      await sleep(500);
      await transitionContext('deployment');
      const deployed = await waitFor(async () => {
        const d = await getContext();
        return (d?.Phase || d?.phase || '').toString().toLowerCase() === 'deployment';
      }, { timeout: 30000, interval: 800 });
      if (!deployed) throw new Error('Context did not reach deployment');
    }
    record('context_deployed', 'ok');

    // Create branch and move to evaluation (to obtain transport/token)
    await createBranch();
    await sleep(600);
    await listBranches();
    if (!state.branch.id) throw new Error('Branch ID not detected after creation');
    record('branch_created', 'ok', { branchId: state.branch.id });

    await patchBranchPhase('evaluation');
    await sleep(1000);
    ctx = await getContext();
    let ssePath = ctx?.Transports?.SSE || ctx?.transports?.sse || '';
    let staticToken = ctx?.StaticToken || ctx?.staticToken || '';
    if (!ssePath) {
      await sleep(1500);
      ctx = await getContext();
      ssePath = ctx?.Transports?.SSE || ctx?.transports?.sse || '';
      staticToken = ctx?.StaticToken || ctx?.staticToken || '';
    }
    // Choose branch SSE path and token; ignore undefined org paths
    let chosenSseG = state.branch?.ssePath || (ssePath && ssePath.includes('/branch/') ? ssePath : '');
    const computedBranchG = (state.ORG_ID && state.CTX_ID && state.branch?.id)
      ? `/org/${state.ORG_ID}/ctx/${state.CTX_ID}/branch/${state.branch.id}/sse` : '';
    if (!chosenSseG || chosenSseG.includes('/org/undefined/')) {
      if (computedBranchG) chosenSseG = computedBranchG;
    }
    if (chosenSseG) setText('kv-branch-sse', chosenSseG);
    if (staticToken) setText('kv-branch-static', staticToken);
    record('branch_eval_transport', chosenSseG ? 'ok' : 'warn', { ssePath: chosenSseG || null });

    if (chosenSseG) {
      await sleep(6000); // allow server to provision branch route
      await disconnectGlobal(); // avoid base /sse diverging the context
      log('Connecting Branch SSE with Bearer…', 'info');
      await connectBranchSSE('bearer', { maxAttempts: 1 }); // single bearer attempt
      const gotBranch2 = await waitFor(() => !!state.branch.sessionId, { timeout: 8000, interval: 400 });
      if (!gotBranch2) throw new Error('Branch sessionId not received (Bearer)');
      await sendBranchToolsListBearer();
      record('branch_sse', 'ok', { mode: 'bearer', branchSessionId: state.branch.sessionId });
      log('Finished branch SSE connect block (ground-up)', 'info');
    } else {
      record('branch_sse', 'skip', { reason: 'no_branch_sse_path' });
    }

    // Phase movement matrix — evaluate behavior across phases and cardinalities
    // Helper: get current branches and phase counts
    const getBranchesNow = async () => {
      const data = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      return Array.isArray(arr) ? arr : [];
    };
    const countByPhase = (list) => {
      const counts = { implementation: 0, evaluation: 0, deployment: 0, maintenance: 0, unknown: 0 };
      list.forEach(b => {
        const p = (b?.Phase || b?.phase || '').toString().toLowerCase();
        if (counts.hasOwnProperty(p)) counts[p]++; else counts.unknown++;
      });
      return counts;
    };
    const patchPhaseById = async (id, phaseName) => {
      // Guard: skip if branch is already in the requested phase to avoid 400 "already in requested phase"
      try {
        const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
        const arr = Array.isArray(list) ? list : (list?.Data || []);
        const b = Array.isArray(arr) ? arr.find(x => (x?.ID || x?.Id || x?.id) === id) : null;
        const current = (b?.Phase || b?.phase || '').toString().toLowerCase();
        if (current && current === phaseName.toLowerCase()) {
          record('patch_skip_same_phase', 'skip', { branchId: id, phase: phaseName });
          return { skipped: true };
        }
      } catch {
        // If we fail to read, continue and let the PATCH attempt handle errors
      }

      // Try once, and if server returns a transient 500 "No context found", wait briefly and retry once.
      try {
        return await apiFetch(`/ctx/${state.CTX_ID}/branch/${id}`, {
          method: 'PATCH',
          headers: bearerHeader(),
          body: JSON.stringify({ Phase: phaseName })
        });
      } catch (e) {
        const msg = (e && e.message) ? e.message : '';
        const transient = msg.includes('HTTP 500') && msg.toLowerCase().includes('no context found');
        if (transient) {
          log(`PATCH retry (transient 500) for branch ${id} -> ${phaseName} after short delay`, 'info');
          await sleep(1200);
          return await apiFetch(`/ctx/${state.CTX_ID}/branch/${id}`, {
            method: 'PATCH',
            headers: bearerHeader(),
            body: JSON.stringify({ Phase: phaseName })
          });
        }
        throw e;
      }
    };

    // Track verdict-related flags
    let presentAfterDeployFlag = null;
    let branchDeployBackOk = null;
    let multipleDeploymentsAllowed = null;

    record('phase_matrix_start', 'ok', { ctxId: state.CTX_ID, branchId: state.branch.id });
    // Keep branch SSE connected during phase changes to avoid losing server-side context

    // Move the current branch evaluation -> implementation
    try {
      await patchPhaseById(state.branch.id, 'implementation');
      record('branch_eval_to_impl', 'ok');
    } catch (e) {
      record('branch_eval_to_impl', 'err', { error: e.message });
    }
    let list1 = await getBranchesNow();
    record('branch_counts_after_impl', 'ok', { counts: countByPhase(list1) });

    // Move back implementation -> evaluation
    try {
      await patchPhaseById(state.branch.id, 'evaluation');
      record('branch_impl_to_eval', 'ok');
    } catch (e) {
      record('branch_impl_to_eval', 'err', { error: e.message });
    }
    let list2 = await getBranchesNow();
    record('branch_counts_after_eval', 'ok', { counts: countByPhase(list2) });

    // While one branch is in evaluation, try to create another branch (expect a new Implementation branch)
    let secondId = null;
    try {
      const created = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
      secondId = created?.ID || created?.Id || created?.id || null;
      record('second_branch_created', secondId ? 'ok' : 'warn', { branchId: secondId });
    } catch (e) {
      record('second_branch_created', 'err', { error: e.message });
    }
    let list3 = await getBranchesNow();
    record('branch_counts_after_second_create', 'ok', { counts: countByPhase(list3) });

    // Deploy the first branch and observe what happens
    let deployedPresent = null;
    try {
      await patchPhaseById(state.branch.id, 'deployment');
      const listAfterDeploy = await getBranchesNow();
      deployedPresent = !!listAfterDeploy.find(b => (b?.ID || b?.Id || b?.id) === state.branch.id);
      presentAfterDeployFlag = deployedPresent;
      record('branch_deploy', 'ok', { presentAfterDeploy: deployedPresent, counts: countByPhase(listAfterDeploy) });
    } catch (e) {
      record('branch_deploy', 'err', { error: e.message });
    }

    // Deployed branch is immutable; do not attempt to patch back (avoid known 500)
    branchDeployBackOk = null;
    record('branch_deploy_to_eval', 'skip', { reason: 'immutable_after_deployment' });

    // If we created a second branch, try moving it between implementation <-> evaluation and then deploying it
    // Ensure a second branch exists to continue iteration (post first deployment)
    if (!secondId) {
      try {
        const created2 = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
        secondId = created2?.ID || created2?.Id || created2?.id || null;
        record('second_branch_created_post_deploy', secondId ? 'ok' : 'warn', { branchId: secondId });
      } catch (e) {
        record('second_branch_created_post_deploy', 'err', { error: e.message });
      }
    }
    if (secondId) {
      // Move second branch through phases up to deployment; do not attempt to change it afterward
      try {
        await patchPhaseById(secondId, 'implementation');
        record('second_to_impl', 'ok');
      } catch (e) {
        record('second_to_impl', 'err', { error: e.message });
      }
      try {
        await patchPhaseById(secondId, 'evaluation');
        record('second_impl_to_eval', 'ok');
      } catch (e) {
        record('second_impl_to_eval', 'err', { error: e.message });
      }
      try {
        await patchPhaseById(secondId, 'deployment');
        const listAfterSecondDeploy = await getBranchesNow();
        const depCounts = countByPhase(listAfterSecondDeploy);
        multipleDeploymentsAllowed = (depCounts.deployment || 0) > 1;
        record('second_branch_deploy', 'ok', { counts: depCounts, multipleDeploymentsAllowed });
      } catch (e) {
        record('second_branch_deploy', 'err', { error: e.message });
      }
    }

    // Maintenance test disabled until server support is available
    record('maintenance_probe', 'skip', { reason: 'disabled_until_server_support' });

    // Wrap up
    record('phase_matrix_done', 'ok');

    // Summarize verdicts for this run
    record('verdicts', 'ok', {
      baseSSESelectsImplementation,
      presentAfterDeploy: presentAfterDeployFlag,
      canMoveDeployedBackToEval: branchDeployBackOk,
      multipleDeploymentsAllowed
    });

    log('Ground-up workflow completed', 'ok'); record('ground_up_done', 'ok');

    // Save log
    const payload = {
      at: new Date().toISOString(),
      config: { MCP_SERVER: state.MCP_SERVER, ORG_ID: state.ORG_ID, CTX_ID: state.CTX_ID },
      events: harnessEvents
    };
    try {
      localStorage.setItem('mcp-harness-last-run', JSON.stringify(payload));
      log('Saved workflow log to localStorage (mcp-harness-last-run)', 'ok');
    } catch (e) {
      log(`Failed to save workflow log to localStorage: ${e.message}`, 'err');
    }
  } catch (e) {
    log(`Ground-up workflow error: ${e.message}`, 'err'); record('ground_up_error', 'err', { message: e.message });
  } finally {
    // Proactively disconnect branch and global SSE to avoid post-run network errors in the console
    try { await disconnectBranch(); } catch {}
    try { await disconnectGlobal(); } catch {}
    workflowGroundUpRunning = false;
  }
}

async function runMultiBranchEvalTest() {
  record('multi_eval_start', 'ok');
  try {
    // Preconditions
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');
    if (!state.ORG_ID) throw new Error('Missing ORG_ID in config');

    // Connect global SSE to ensure we can call tools if needed
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000, interval: 300 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    // Ensure CTX_ID selected
    if (!state.CTX_ID) {
      const data = await listContexts();
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
      log(`CTX_ID set to ${state.CTX_ID}`, 'ok');
    }

    // Ensure context is in deployment
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      log(`Transition context to deployment from ${phase || 'unknown'}`, 'info');
      await transitionContext('evaluation'); await sleep(500);
      await transitionContext('deployment');
      const deployed = await waitFor(async () => {
        const d = await getContext();
        const p = String((d?.Phase || d?.phase || '')).toLowerCase();
        return p === 'deployment';
      }, { timeout: 30000, interval: 800 });
      if (!deployed) throw new Error('Context did not reach deployment');
    }

    // Helper to extract ID from create response; fallback to newest by timestamp
    async function ensureBranchIdFromCreate(resp) {
      let id = resp?.ID || resp?.Id || resp?.id || resp?.Branch?.ID || resp?.branch?.id || '';
      if (id) return String(id);
      // Fallback: list and pick most recently updated/created
      const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
      const arr = Array.isArray(list) ? list : (list?.Data || []);
      const items = Array.isArray(arr) ? arr : [];
      if (!items.length) return '';
      const scored = items.map(b => {
        const u = Date.parse(b.UpdatedAt || b.updatedAt || b.Updated || b.updated || '') || 0;
        const c = Date.parse(b.CreatedAt || b.createdAt || b.Created || b.created || '') || 0;
        return { id: String(b.ID || b.Id || b.id || ''), score: Math.max(u, c) };
      }).filter(x => x.id);
      scored.sort((a, b) => b.score - a.score);
      return scored[0]?.id || '';
    }

    // Create Branch A -> evaluation
    const createA = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const aId = await ensureBranchIdFromCreate(createA);
    if (!aId) throw new Error('Failed to determine Branch A ID');
    await apiFetch(`/ctx/${state.CTX_ID}/branch/${aId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'evaluation' }) });
    log(`Branch A ${aId} moved to evaluation`, 'ok');

    // Create Branch B -> evaluation
    const createB = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const bId = await ensureBranchIdFromCreate(createB);
    if (!bId) throw new Error('Failed to determine Branch B ID');
    await apiFetch(`/ctx/${state.CTX_ID}/branch/${bId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'evaluation' }) });
    log(`Branch B ${bId} moved to evaluation`, 'ok');

    // Disconnect global to avoid base /sse selecting a fresh context
    await disconnectGlobal();

    // Connect branch SSE for both (Bearer)
    await Promise.all([ connectBranchSSEForId(aId), connectBranchSSEForId(bId) ]);
    const gotA = await waitFor(() => !!(state.branchSessions?.[aId]?.sessionId), { timeout: 15000, interval: 400 });
    const gotB = await waitFor(() => !!(state.branchSessions?.[bId]?.sessionId), { timeout: 15000, interval: 400 });
    if (!gotA || !gotB) throw new Error('Branch sessionId(s) not received');

    // Snapshot counters
    const aSeen0 = { ...state.branchSessions[aId].seen };
    const bSeen0 = { ...state.branchSessions[bId].seen };

    // Send tools/list to both
    await sendToolsListForBranch(aId);
    await sendToolsListForBranch(bId);

    // Send different tools per branch (results may be success or error; we only check delivery isolation)
    const toolA = 'get_user_profile';
    const toolB = 'get_connections';
    try { await sendBranchToolCallForBranch(aId, toolA, {}); } catch {}
    try { await sendBranchToolCallForBranch(bId, toolB, {}); } catch {}

    // Wait for SSE deliveries
    await sleep(2500);

    // Compare counters
    const aSeen1 = state.branchSessions[aId].seen;
    const bSeen1 = state.branchSessions[bId].seen;

    record('multi_eval_seen', 'ok', { aId, bId, aBefore: aSeen0, aAfter: aSeen1, bBefore: bSeen0, bAfter: bSeen1 });
    log(`Branch A tools/list count: ${aSeen1.toolsList} (was ${aSeen0.toolsList})`, 'info');
    log(`Branch B tools/list count: ${bSeen1.toolsList} (was ${bSeen0.toolsList})`, 'info');

    const pass = (aSeen1.toolsList > aSeen0.toolsList) && (bSeen1.toolsList > bSeen0.toolsList);
    record('multi_eval_verdict', pass ? 'ok' : 'err', { aId, bId, aSeen: aSeen1, bSeen: bSeen1 });
    log(`Multi-branch evaluation isolation test ${pass ? 'PASSED' : 'FAILED'}`, pass ? 'ok' : 'err');

    // Cleanup
    await disconnectBranchSession(aId);
    await disconnectBranchSession(bId);
  } catch (e) {
    record('multi_eval_error', 'err', { message: e.message });
    log(`Multi-branch evaluation test error: ${e.message}`, 'err');
  } finally {
    // Try to leave no SSE open
    try { await disconnectGlobal(); } catch {}
  }
}

async function runDeploymentExclusivityTest() {
  record('deploy_exclusive_start', 'ok');
  try {
    // Preconditions
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');

    // Connect global SSE
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000, interval: 300 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    // Ensure CTX_ID selected
    if (!state.CTX_ID) {
      const data = await listContexts();
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
      log(`CTX_ID set to ${state.CTX_ID}`, 'ok');
    }

    // Ensure context is in deployment
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      log(`Transition context to deployment from ${phase || 'unknown'}`, 'info');
      await transitionContext('evaluation'); await sleep(500);
      await transitionContext('deployment');
      const deployed = await waitFor(async () => {
        const d = await getContext();
        const p = String((d?.Phase || d?.phase || '')).toLowerCase();
        return p === 'deployment';
      }, { timeout: 30000, interval: 800 });
      if (!deployed) throw new Error('Context did not reach deployment');
    }
    record('deploy_ctx_ready', 'ok', { ctxId: state.CTX_ID });

    // Helpers
    async function ensureBranchIdFromCreate(resp) {
      let id = resp?.ID || resp?.Id || resp?.id || resp?.Branch?.ID || resp?.branch?.id || '';
      if (id) return String(id);
      const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
      const arr = Array.isArray(list) ? list : (list?.Data || []);
      const items = Array.isArray(arr) ? arr : [];
      if (!items.length) return '';
      const scored = items.map(b => {
        const u = Date.parse(b.UpdatedAt || b.updatedAt || b.Updated || b.updated || '') || 0;
        const c = Date.parse(b.CreatedAt || b.createdAt || b.Created || b.created || '') || 0;
        return { id: String(b.ID || b.Id || b.id || ''), score: Math.max(u, c) };
      }).filter(x => x.id);
      scored.sort((a, b) => b.score - a.score);
      return scored[0]?.id || '';
    }

    async function listBranchesNorm() {
      const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
      const arr = Array.isArray(list) ? list : (list?.Data || []);
      const items = Array.isArray(arr) ? arr : [];
      return items.map(b => {
        const id = String(b?.ID || b?.Id || b?.id || '');
        const ph = String((b?.Phase || b?.phase || '')).toLowerCase();
        return { id, phase: ph };
      }).filter(x => x.id);
    }

    function countByPhase(items) {
      const counts = { implementation: 0, evaluation: 0, deployment: 0, maintenance: 0, unknown: 0 };
      items.forEach(b => {
        const p = b.phase || 'unknown';
        if (counts.hasOwnProperty(p)) counts[p]++; else counts.unknown++;
      });
      return counts;
    }

    async function patchBranchPhaseById(id, phaseName) {
      // Guard: skip if already in phase
      try {
        const items = await listBranchesNorm();
        const found = items.find(b => b.id === id);
        if (found && found.phase === phaseName.toLowerCase()) {
          record('patch_skip_same_phase', 'skip', { branchId: id, phase: phaseName });
          return { skipped: true };
        }
      } catch {}
      // Try with single retry on transient "no context found"
      try {
        return await apiFetch(`/ctx/${state.CTX_ID}/branch/${id}`, {
          method: 'PATCH',
          headers: bearerHeader(),
          body: JSON.stringify({ Phase: phaseName })
        });
      } catch (e) {
        const msg = (e && e.message) ? e.message.toLowerCase() : '';
        if (msg.includes('http 500') && msg.includes('no context found')) {
          log(`PATCH transient error for ${id} -> ${phaseName}, retrying…`, 'info');
          await sleep(1200);
          return await apiFetch(`/ctx/${state.CTX_ID}/branch/${id}`, {
            method: 'PATCH',
            headers: bearerHeader(),
            body: JSON.stringify({ Phase: phaseName })
          });
        }
        throw e;
      }
    }

    async function waitBranchPhase(id, phaseName, timeout = 20000) {
      const ok = await waitFor(async () => {
        const items = await listBranchesNorm();
        const found = items.find(b => b.id === id);
        return found && found.phase === phaseName.toLowerCase();
      }, { timeout, interval: 500 });
      if (!ok) throw new Error(`Branch ${id} did not reach phase ${phaseName}`);
    }

    // Create Branch A → evaluation
    const createA = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const aId = await ensureBranchIdFromCreate(createA);
    if (!aId) throw new Error('Failed to determine Branch A ID');
    record('deploy_branch_a_created', 'ok', { aId });
    await patchBranchPhaseById(aId, 'evaluation');
    await waitBranchPhase(aId, 'evaluation', 20000);
    record('deploy_branch_a_to_eval', 'ok', { aId });

    // Create Branch B (capture initial phase), then → evaluation
    const createB = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const bId = await ensureBranchIdFromCreate(createB);
    if (!bId) throw new Error('Failed to determine Branch B ID');
    let branchesAfterBCreate = await listBranchesNorm();
    const bInitial = (branchesAfterBCreate.find(b => b.id === bId)?.phase) || 'unknown';
    record('deploy_branch_b_created', 'ok', { bId, initialPhase: bInitial });
    if (bInitial !== 'evaluation') {
      await patchBranchPhaseById(bId, 'evaluation');
      await waitBranchPhase(bId, 'evaluation', 20000);
    }
    record('deploy_branch_b_to_eval', 'ok', { bId });

    // Baseline counts before any deployment
    let beforeCounts = countByPhase(await listBranchesNorm());
    record('deploy_before_counts', 'ok', beforeCounts);

    // Deploy A
    await patchBranchPhaseById(aId, 'deployment');
    await waitBranchPhase(aId, 'deployment', 30000);
    let afterA = await listBranchesNorm();
    let afterACounts = countByPhase(afterA);
    const deployedAfterA = afterA.filter(b => b.phase === 'deployment').map(b => b.id);
    record('deploy_after_a_counts', 'ok', { counts: afterACounts, deployedIds: deployedAfterA });

    // Deploy B (expect "last man wins")
    await patchBranchPhaseById(bId, 'deployment');
    await waitBranchPhase(bId, 'deployment', 30000);
    let afterB = await listBranchesNorm();
    let afterBCounts = countByPhase(afterB);
    const deployedAfterB = afterB.filter(b => b.phase === 'deployment').map(b => b.id);
    record('deploy_after_b_counts', 'ok', { counts: afterBCounts, deployedIds: deployedAfterB });

    // Verdicts
    const aWasDeployed = deployedAfterA.includes(aId);
    const exclusiveAfterA = deployedAfterA.length === 1;
    const exclusiveAfterB = deployedAfterB.length === 1;
    const lastManWins = exclusiveAfterB && deployedAfterB[0] === bId;
    const multipleDeploymentsObserved = deployedAfterB.length > 1;

    record('deploy_exclusive_verdict', lastManWins ? 'ok' : 'err', {
      aId, bId,
      aWasDeployed, exclusiveAfterA,
      exclusiveAfterB, lastManWins,
      multipleDeploymentsObserved,
      deployedAfterA, deployedAfterB
    });

    log(`Deployment exclusivity: after A -> ${JSON.stringify(deployedAfterA)}, after B -> ${JSON.stringify(deployedAfterB)}. Last-man-wins=${lastManWins}`, lastManWins ? 'ok' : 'err');

    // Optional: Try to demote A after B deployment to see server behavior
    try {
      await patchBranchPhaseById(aId, 'evaluation');
      // If succeeds, capture phase now
      const items = await listBranchesNorm();
      const aNow = items.find(x => x.id === aId)?.phase || 'unknown';
      record('deploy_attempt_demote_a_after_b', 'ok', { aPhaseNow: aNow });
    } catch (e) {
      record('deploy_attempt_demote_a_after_b', 'err', { message: e.message });
    }
  } catch (e) {
    record('deploy_exclusive_error', 'err', { message: e.message });
    log(`Deployment exclusivity test error: ${e.message}`, 'err');
  } finally {
    try { await disconnectGlobal(); } catch {}
  }
}

async function runAuthRoutingNegativesTest() {
  record('auth_neg_start', 'ok');
  try {
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');
    if (!state.ORG_ID) throw new Error('Missing ORG_ID in config');

    // Connect global SSE
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000, interval: 300 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    // Ensure CTX_ID
    if (!state.CTX_ID) {
      const data = await listContexts();
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
      log(`CTX_ID set to ${state.CTX_ID}`, 'ok');
    }

    // Ensure context is in deployment
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      log(`Transition context to deployment from ${phase || 'unknown'}`, 'info');
      await transitionContext('evaluation'); await sleep(500);
      await transitionContext('deployment');
      const deployed = await waitFor(async () => {
        const d = await getContext();
        const p = String((d?.Phase || d?.phase || '')).toLowerCase();
        return p === 'deployment';
      }, { timeout: 30000, interval: 800 });
      if (!deployed) throw new Error('Context did not reach deployment');
    }

    // Helper: extract branch ID from create response or list
    async function ensureBranchIdFromCreate(resp) {
      let id = resp?.ID || resp?.Id || resp?.id || resp?.Branch?.ID || resp?.branch?.id || '';
      if (id) return String(id);
      const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
      const arr = Array.isArray(list) ? list : (list?.Data || []);
      const items = Array.isArray(arr) ? arr : [];
      const scored = items.map(b => {
        const u = Date.parse(b.UpdatedAt || b.updatedAt || b.Updated || b.updated || '') || 0;
        const c = Date.parse(b.CreatedAt || b.createdAt || b.Created || b.created || '') || 0;
        return { id: String(b.ID || b.Id || b.id || ''), score: Math.max(u, c) };
      }).filter(x => x.id);
      scored.sort((a, b) => b.score - a.score);
      return scored[0]?.id || '';
    }

    // Create A and B -> evaluation
    const createA = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const aId = await ensureBranchIdFromCreate(createA);
    if (!aId) throw new Error('Failed to determine Branch A ID');
    await apiFetch(`/ctx/${state.CTX_ID}/branch/${aId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'evaluation' }) });

    const createB = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const bId = await ensureBranchIdFromCreate(createB);
    if (!bId) throw new Error('Failed to determine Branch B ID');
    await apiFetch(`/ctx/${state.CTX_ID}/branch/${bId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'evaluation' }) });

    // Disconnect global to avoid base /sse selection
    await disconnectGlobal();

    // Connect branch SSE for both (Bearer)
    await Promise.all([ connectBranchSSEForId(aId), connectBranchSSEForId(bId) ]);
    const gotA = await waitFor(() => !!(state.branchSessions?.[aId]?.sessionId), { timeout: 15000, interval: 400 });
    const gotB = await waitFor(() => !!(state.branchSessions?.[bId]?.sessionId), { timeout: 15000, interval: 400 });
    if (!gotA || !gotB) throw new Error('Branch sessionId(s) not received');

    // Snapshot counters
    const aSeen0 = { ...state.branchSessions[aId].seen };
    const bSeen0 = { ...state.branchSessions[bId].seen };

    // Prepare requests
    const urlA = `${MCP_BASE()}/messages?sessionId=${state.branchSessions[aId].sessionId}`;
    const urlB = `${MCP_BASE()}/messages?sessionId=${state.branchSessions[bId].sessionId}`;
    const bodyToolsList = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/list', params: {} });

    // 1) Wrong auth type (Static against Bearer-opened SSE)
    const resAStatic = await fetch(urlA, { method: 'POST', headers: { 'Content-Type': 'application/json', ...staticHeader('invalid_static_token') }, body: bodyToolsList });
    const txtAStatic = await resAStatic.text();
    log(`AuthNeg: A tools/list with Static -> ${resAStatic.status} ${txtAStatic}`, resAStatic.ok ? 'err' : 'ok');

    const resBStatic = await fetch(urlB, { method: 'POST', headers: { 'Content-Type': 'application/json', ...staticHeader('invalid_static_token') }, body: bodyToolsList });
    const txtBStatic = await resBStatic.text();
    log(`AuthNeg: B tools/list with Static -> ${resBStatic.status} ${txtBStatic}`, resBStatic.ok ? 'err' : 'ok');

    // 2) Bogus sessionId (append a char) with correct Bearer
    const bogusUrlA = `${MCP_BASE()}/messages?sessionId=${state.branchSessions[aId].sessionId}x`;
    const resBogus = await fetch(bogusUrlA, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearerHeader() }, body: bodyToolsList });
    const txtBogus = await resBogus.text();
    log(`AuthNeg: A tools/list with bogus sessionId -> ${resBogus.status} ${txtBogus}`, resBogus.ok ? 'err' : 'ok');

    // Allow any SSE deliveries (should be none for wrong-auth/bogus)
    await sleep(1500);

    // Read counters again
    const aSeen1 = state.branchSessions[aId].seen;
    const bSeen1 = state.branchSessions[bId].seen;

    const staticRejected = (!resAStatic.ok) && (!resBStatic.ok);
    const bogusRejected = !resBogus.ok;
    const unchangedAfterStatic = (aSeen1.toolsList === aSeen0.toolsList) && (bSeen1.toolsList === bSeen0.toolsList);

    record('auth_neg_results', 'ok', {
      aId, bId,
      staticRejected, bogusRejected, unchangedAfterStatic,
      countersBefore: { a: aSeen0, b: bSeen0 },
      countersAfter: { a: aSeen1, b: bSeen1 },
      statuses: { aStatic: resAStatic.status, bStatic: resBStatic.status, bogus: resBogus.status }
    });

    const pass = staticRejected && bogusRejected && unchangedAfterStatic;
    record('auth_neg_verdict', pass ? 'ok' : 'err', { pass });
    log(`Auth/Routing negatives test ${pass ? 'PASSED' : 'FAILED'}`, pass ? 'ok' : 'err');

    // Cleanup
    await disconnectBranchSession(aId);
    await disconnectBranchSession(bId);
  } catch (e) {
    record('auth_neg_error', 'err', { message: e.message });
    log(`Auth/Routing negatives test error: ${e.message}`, 'err');
  } finally {
    try { await disconnectGlobal(); } catch {}
  }
}

async function runConcurrentDeployRaceTest() {
  record('deploy_race_start', 'ok');
  try {
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');

    // Connect global SSE
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000, interval: 300 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    // Ensure CTX_ID
    if (!state.CTX_ID) {
      const data = await listContexts();
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
      log(`CTX_ID set to ${state.CTX_ID}`, 'ok');
    }

    // Ensure context is in deployment
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      await transitionContext('evaluation'); await sleep(500);
      await transitionContext('deployment');
      const ok = await waitFor(async () => {
        const d = await getContext();
        const p = String((d?.Phase || d?.phase || '')).toLowerCase();
        return p === 'deployment';
      }, { timeout: 30000, interval: 800 });
      if (!ok) throw new Error('Context did not reach deployment');
    }

    // Helpers
    async function ensureBranchIdFromCreate(resp) {
      let id = resp?.ID || resp?.Id || resp?.id || resp?.Branch?.ID || resp?.branch?.id || '';
      if (id) return String(id);
      const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
      const arr = Array.isArray(list) ? list : (list?.Data || []);
      const items = Array.isArray(arr) ? arr : [];
      const scored = items.map(b => {
        const u = Date.parse(b.UpdatedAt || b.updatedAt || b.Updated || b.updated || '') || 0;
        const c = Date.parse(b.CreatedAt || b.createdAt || b.Created || b.created || '') || 0;
        return { id: String(b.ID || b.Id || b.id || ''), score: Math.max(u, c) };
      }).filter(x => x.id);
      scored.sort((a, b) => b.score - a.score);
      return scored[0]?.id || '';
    }
    async function listBranchesNorm() {
      const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
      const arr = Array.isArray(list) ? list : (list?.Data || []);
      const items = Array.isArray(arr) ? arr : [];
      return items.map(b => {
        const id = String(b?.ID || b?.Id || b?.id || '');
        const ph = String((b?.Phase || b?.phase || '')).toLowerCase();
        return { id, phase: ph };
      }).filter(x => x.id);
    }
    function countByPhase(items) {
      const counts = { implementation: 0, evaluation: 0, deployment: 0, maintenance: 0, unknown: 0 };
      items.forEach(b => { const p = b.phase || 'unknown'; if (counts.hasOwnProperty(p)) counts[p]++; else counts.unknown++; });
      return counts;
    }
    async function patchBranchPhaseById(id, phaseName) {
      return await apiFetch(`/ctx/${state.CTX_ID}/branch/${id}`, {
        method: 'PATCH',
        headers: bearerHeader(),
        body: JSON.stringify({ Phase: phaseName })
      });
    }
    async function waitBranchPhase(id, phaseName, timeout = 20000) {
      const ok = await waitFor(async () => {
        const items = await listBranchesNorm();
        const found = items.find(b => b.id === id);
        return found && found.phase === phaseName.toLowerCase();
      }, { timeout, interval: 500 });
      if (!ok) throw new Error(`Branch ${id} did not reach phase ${phaseName}`);
    }

    // Create A and B -> evaluation
    const createA = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const aId = await ensureBranchIdFromCreate(createA);
    if (!aId) throw new Error('Failed to determine Branch A ID');
    await patchBranchPhaseById(aId, 'evaluation');
    await waitBranchPhase(aId, 'evaluation', 20000);

    const createB = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const bId = await ensureBranchIdFromCreate(createB);
    if (!bId) throw new Error('Failed to determine Branch B ID');
    await patchBranchPhaseById(bId, 'evaluation');
    await waitBranchPhase(bId, 'evaluation', 20000);

    // Baseline before race
    const before = await listBranchesNorm();
    record('deploy_race_before', 'ok', { counts: countByPhase(before) });

    // Fire near-simultaneous deployments (small skew)
    const p1 = patchBranchPhaseById(aId, 'deployment');
    await sleep(80);
    const p2 = patchBranchPhaseById(bId, 'deployment');
    const results = await Promise.allSettled([p1, p2]);
    record('deploy_race_patch_results', 'ok', { results });

    // Wait until at least one is in deployment
    const okAny = await waitFor(async () => {
      const items = await listBranchesNorm();
      return items.some(b => b.phase === 'deployment');
    }, { timeout: 30000, interval: 500 });
    if (!okAny) throw new Error('No branch reached deployment in race');

    // Final snapshot
    const after = await listBranchesNorm();
    const deployed = after.filter(b => b.phase === 'deployment').map(b => b.id);
    const counts = countByPhase(after);
    const singleWinner = deployed.length === 1;
    const winnerId = singleWinner ? deployed[0] : null;

    record('deploy_race_after', 'ok', { counts, deployed, winnerId });
    log(`Concurrent deploy race: deployed=${JSON.stringify(deployed)} winner=${winnerId || 'n/a'}`, singleWinner ? 'ok' : 'err');

    record('deploy_race_verdict', singleWinner ? 'ok' : 'err', { singleWinner, winnerId });
  } catch (e) {
    record('deploy_race_error', 'err', { message: e.message });
    log(`Concurrent deploy race test error: ${e.message}`, 'err');
  } finally {
    try { await disconnectGlobal(); } catch {}
  }
}

/* Await the next parsed JSON SSE event for a branch that matches a predicate */
async function awaitBranchEvent(branchId, predicate, { timeout = 10000, interval = 200 } = {}) {
  const s = state.branchSessions?.[branchId];
  if (!s) throw new Error(`No branch session bucket for ${branchId}`);
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      // scan existing queued events
      for (let i = 0; i < s.events.length; i++) {
        const ev = s.events[i];
        if (predicate(ev)) {
          s.events.splice(i, 1);
          return ev;
        }
      }
    } catch {}
    await sleep(interval);
  }
  return null;
}

/* Await next global SSE JSON event that matches a predicate */
async function awaitGlobalEvent(predicate, { timeout = 10000, interval = 200 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      for (let i = 0; i < state.globalEvents.length; i++) {
        const ev = state.globalEvents[i];
        if (predicate(ev)) {
          state.globalEvents.splice(i, 1);
          return ev;
        }
      }
    } catch {}
    await sleep(interval);
  }
  return null;
}

/* Send tools/list on Global SSE and await result.tools */
async function getGlobalToolsList({ timeout = 15000 } = {}) {
  await sendGlobalToolsList();
  const ev = await awaitGlobalEvent(obj => Array.isArray(obj?.result?.tools), { timeout, interval: 250 });
  if (!ev) throw new Error('Timed out waiting for global tools/list result');
  return ev.result.tools || [];
}

/* Send tools/list on Branch SSE and await result.tools */
async function getBranchToolsListViaToolsList(branchId, { timeout = 15000 } = {}) {
  await sendToolsListForBranch(branchId);
  const ev = await awaitBranchEvent(branchId, (obj) => Array.isArray(obj?.result?.tools), { timeout, interval: 250 });
  if (!ev) throw new Error(`Timed out waiting for tools/list on branch ${branchId}`);
  return ev.result.tools || [];
}

/* Parse tools array from a JSON-RPC SSE event produced by get_connection_based_tools */
function parseToolsFromEvent(ev) {
  try {
    const content = ev?.result?.content;
    if (!Array.isArray(content)) return null;
    const textItem = content.find(x => x && x.type === 'text' && typeof x.text === 'string');
    if (!textItem) return null;
    const parsed = JSON.parse(textItem.text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/* Get full connection-based tools list for a branch via JSON-RPC */
async function getBranchToolsList(branchId) {
  await sendBranchToolCallForBranch(branchId, 'get_connection_based_tools', {});
  const ev = await awaitBranchEvent(branchId, (obj) => !!parseToolsFromEvent(obj), { timeout: 15000, interval: 250 });
  if (!ev) throw new Error(`Timed out waiting for tools list on branch ${branchId}`);
  return parseToolsFromEvent(ev) || [];
}

/* Update a tool Title via branch session */
async function updateToolTitleViaBranch(branchId, toolId, newTitle) {
  const ok = await sendBranchToolCallForBranch(branchId, 'update_connection_based_tool', { ID: toolId, Title: newTitle });
  // Wait briefly for SSE delivery (best-effort)
  await sleep(800);
  return ok;
}

/* Heuristic: developer tool names to exclude from mutation tests */
const DEV_TOOL_NAMES = new Set([
  'get_user_profile','retrieve_profile',
  'get_connections','add_connection','remove_connection',
  'get_connection_based_tools','get_tools',
  'update_connection_based_tool','update_tool',
  'refresh_connection','preflight_connection',
  'create_static_token','remove_static_token',
  'update_persona','transition_context','deploy_context',
  'list_hubs','get_context_details'
]);

function pickCandidateTool(tools) {
  // Prefer a non-developer tool with ID and Title
  return (tools || []).find(t => {
    const name = t?.Name || t?.name || '';
    return name && !DEV_TOOL_NAMES.has(name) && t?.ID;
  }) || null;
}

/* Test: Mutation visibility across evaluation branches (expect branch-scoped) */
async function runMutationVisibilityTest() {
  record('mutation_visibility_start', 'ok');
  try {
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');
    if (!state.ORG_ID) throw new Error('Missing ORG_ID in config');

    // Global SSE for management
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    // Ensure CTX_ID
    if (!state.CTX_ID) {
      const data = await apiFetch('/ctx', { headers: bearerHeader() });
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
    }

    // Ensure context deployed
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      await transitionContext('evaluation'); await sleep(300);
      await transitionContext('deployment');
      const ok = await waitFor(async () => String((await getContext())?.Phase || '').toLowerCase() === 'deployment', { timeout: 30000, interval: 800 });
      if (!ok) throw new Error('Context did not reach deployment');
    }

    // Create A -> eval, B -> eval
    async function ensureBranchIdFromCreate(resp) {
      let id = resp?.ID || resp?.Id || resp?.id || resp?.Branch?.ID || resp?.branch?.id || '';
      if (id) return String(id);
      const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
      const arr = Array.isArray(list) ? list : (list?.Data || []);
      const items = Array.isArray(arr) ? arr : [];
      if (!items.length) return '';
      const scored = items.map(b => {
        const u = Date.parse(b.UpdatedAt || b.updatedAt || b.Updated || b.updated || '') || 0;
        const c = Date.parse(b.CreatedAt || b.createdAt || b.Created || b.created || '') || 0;
        return { id: String(b.ID || b.Id || b.id || ''), score: Math.max(u, c) };
      }).filter(x => x.id);
      scored.sort((a, b) => b.score - a.score);
      return scored[0]?.id || '';
    }

    const createA = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const aId = await ensureBranchIdFromCreate(createA);
    if (!aId) throw new Error('No Branch A ID');
    await apiFetch(`/ctx/${state.CTX_ID}/branch/${aId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'evaluation' }) });

    const createB = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const bId = await ensureBranchIdFromCreate(createB);
    if (!bId) throw new Error('No Branch B ID');
    await apiFetch(`/ctx/${state.CTX_ID}/branch/${bId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'evaluation' }) });

    // Connect branch SSE for both
    await disconnectGlobal();
    await Promise.all([ connectBranchSSEForId(aId), connectBranchSSEForId(bId) ]);
    const gotA = await waitFor(() => !!(state.branchSessions?.[aId]?.sessionId), { timeout: 15000 });
    const gotB = await waitFor(() => !!(state.branchSessions?.[bId]?.sessionId), { timeout: 15000 });
    if (!gotA || !gotB) throw new Error('No branch sessionId(s)');

    // Get initial tool lists
    const toolsA0 = await getBranchToolsList(aId);
    const toolsB0 = await getBranchToolsList(bId);

    const candA = pickCandidateTool(toolsA0);
    if (!candA) throw new Error('No candidate tool found to mutate');
    const name = candA.Name || candA.name;
    const idA = candA.ID;
    const aTitle0 = candA.Title || '';
    const bMatch0 = (toolsB0 || []).find(t => (t.Name || t.name) === name);
    const bTitle0 = bMatch0 ? (bMatch0.Title || '') : null;

    record('mutation_candidate', 'ok', { branchA: aId, branchB: bId, toolName: name, toolIdA: idA, aTitle0, bTitle0 });

    // Update Title on A
    const newTitle = `Harness Title ${Date.now()}`;
    await updateToolTitleViaBranch(aId, idA, newTitle);

    // Re-fetch lists
    const toolsA1 = await getBranchToolsList(aId);
    const toolsB1 = await getBranchToolsList(bId);
    const aAfter = (toolsA1 || []).find(t => (t.Name || t.name) === name);
    const bAfter = (toolsB1 || []).find(t => (t.Name || t.name) === name);
    const aTitle1 = aAfter ? (aAfter.Title || '') : null;
    const bTitle1 = bAfter ? (bAfter.Title || '') : null;

    const aChanged = aTitle1 === newTitle;
    const bUnchanged = bTitle1 === bTitle0;

    record('mutation_visibility_observed', 'ok', { aChanged, bUnchanged, aTitle0, aTitle1, bTitle0, bTitle1 });

    const pass = aChanged && bUnchanged;
    record('mutation_visibility_verdict', pass ? 'ok' : 'err', { pass });

    // Attempt to revert A's title to original for cleanliness
    try { await updateToolTitleViaBranch(aId, idA, aTitle0 || (name || '')); } catch {}

    // Cleanup
    await disconnectBranchSession(aId);
    await disconnectBranchSession(bId);
  } catch (e) {
    record('mutation_visibility_error', 'err', { message: e.message });
    log(`Mutation visibility test error: ${e.message}`, 'err');
  } finally {
    try { await disconnectGlobal(); } catch {}
  }
}

/* Test: Stale session invalidation on phase change */
async function runStaleSessionInvalidationTest() {
  record('stale_session_start', 'ok');
  try {
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');
    if (!state.ORG_ID) throw new Error('Missing ORG_ID in config');

    // Global SSE
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    // Ensure CTX_ID and deployment
    if (!state.CTX_ID) {
      const data = await apiFetch('/ctx', { headers: bearerHeader() });
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
    }
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      await transitionContext('evaluation'); await sleep(300);
      await transitionContext('deployment');
      const ok = await waitFor(async () => String((await getContext())?.Phase || '').toLowerCase() === 'deployment', { timeout: 30000, interval: 800 });
      if (!ok) throw new Error('Context did not reach deployment');
    }

    // Ensure a single branch exists and is in evaluation
    const aId = await getOrCreateSingleBranchId();
    await ensureBranchPhase(aId, 'evaluation');

    // Connect A SSE
    await disconnectGlobal();
    await connectBranchSSEForId(aId);
    const gotA = await waitFor(() => !!(state.branchSessions?.[aId]?.sessionId), { timeout: 15000 });
    if (!gotA) throw new Error('Branch A sessionId not received');
    const sess = state.branchSessions[aId].sessionId;
    const seen0 = state.branchSessions[aId].seen.jsonCount;

    // Promote A -> deployment (invalidate session) — skip test if deployment unavailable
    let okDep = false;
    try {
      await apiFetch(`/ctx/${state.CTX_ID}/branch/${aId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'deployment' }) });
      okDep = await waitFor(async () => {
        const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
        const arr = Array.isArray(list) ? list : (list?.Data || []);
        const found = (arr || []).find(b => String(b?.ID || b?.Id || b?.id || '') === aId);
        const ph = String((found?.Phase || found?.phase || '')).toLowerCase();
        return ph === 'deployment';
      }, { timeout: 30000, interval: 500 });
    } catch (e) {
      okDep = false;
    }

    if (!okDep) {
      record('stale_session_skipped', 'skip', { reason: 'deployment_unavailable' });
      log('Stale session test skipped (deployment unavailable)', 'info');
      await disconnectBranchSession(aId);
      return;
    }

    // Try to post using old sessionId
    const url = `${MCP_BASE()}/messages?sessionId=${sess}`;
    const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/list', params: {} });
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearerHeader() }, body });
    const txt = await res.text();
    log(`StaleSession: tools/list with old session -> ${res.status} ${txt}`, res.ok ? 'err' : 'ok');

    await sleep(1200);
    const seen1 = state.branchSessions[aId]?.seen?.jsonCount || 0;

    const rejected = !res.ok;
    const noNewEvents = seen1 === seen0;

    record('stale_session_results', 'ok', { rejected, noNewEvents, status: res.status, body: txt, seen0, seen1 });
    const pass = rejected && noNewEvents;
    record('stale_session_verdict', pass ? 'ok' : 'err', { pass });

    // Cleanup
    await disconnectBranchSession(aId);
  } catch (e) {
    record('stale_session_error', 'err', { message: e.message });
    log(`Stale session test error: ${e.message}`, 'err');
  } finally {
    try { await disconnectGlobal(); } catch {}
  }
}

/* Test: Branch delete and SSE teardown */
async function runBranchDeleteTeardownTest() {
  record('branch_delete_start', 'ok');
  try {
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');
    if (!state.ORG_ID) throw new Error('Missing ORG_ID in config');

    // Global SSE
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    // Ensure CTX_ID and deployment
    if (!state.CTX_ID) {
      const data = await apiFetch('/ctx', { headers: bearerHeader() });
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
    }
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      await transitionContext('evaluation'); await sleep(300);
      await transitionContext('deployment');
      const ok = await waitFor(async () => String((await getContext())?.Phase || '').toLowerCase() === 'deployment', { timeout: 30000, interval: 800 });
      if (!ok) throw new Error('Context did not reach deployment');
    }

    // Create B -> evaluation
    const createB = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const bId = String(createB?.ID || createB?.Id || createB?.id || createB?.Branch?.ID || createB?.branch?.id || '');
    if (!bId) throw new Error('No Branch B ID');
    await apiFetch(`/ctx/${state.CTX_ID}/branch/${bId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'evaluation' }) });

    // Connect B SSE
    await disconnectGlobal();
    await connectBranchSSEForId(bId);
    const gotB = await waitFor(() => !!(state.branchSessions?.[bId]?.sessionId), { timeout: 15000 });
    if (!gotB) throw new Error('Branch B sessionId not received');
    const sess = state.branchSessions[bId].sessionId;
    const seen0 = state.branchSessions[bId].seen.jsonCount;

    // Delete the branch
    await apiFetch(`/ctx/${state.CTX_ID}/branch/${bId}`, { method: 'DELETE', headers: bearerHeader() });
    record('branch_delete_request', 'ok', { bId });

    // Verify not listed
    const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
    const arr = Array.isArray(list) ? list : (list?.Data || []);
    const stillThere = (arr || []).some(b => String(b?.ID || b?.Id || b?.id || '') === bId);

    // Try to post using old sessionId
    const url = `${MCP_BASE()}/messages?sessionId=${sess}`;
    const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/list', params: {} });
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearerHeader() }, body });
    const txt = await res.text();
    log(`BranchDelete: tools/list with deleted session -> ${res.status} ${txt}`, res.ok ? 'err' : 'ok');

    await sleep(1200);
    const seen1 = state.branchSessions[bId]?.seen?.jsonCount || 0;

    const removedFromList = !stillThere;
    const rejected = !res.ok;
    const noNewEvents = seen1 === seen0;

    record('branch_delete_results', 'ok', { removedFromList, rejected, noNewEvents, status: res.status, body: txt });
    const pass = removedFromList && rejected && noNewEvents;
    record('branch_delete_verdict', pass ? 'ok' : 'err', { pass });

    // Cleanup (reader likely closed by server; ensure we don't hold it)
    await disconnectBranchSession(bId);
  } catch (e) {
    record('branch_delete_error', 'err', { message: e.message });
    log(`Branch delete teardown test error: ${e.message}`, 'err');
  } finally {
    try { await disconnectGlobal(); } catch {}
  }
}

/* Test: Implementation-slot enforcement (B starts in implementation while A is in evaluation) */
async function runImplementationSlotTest() {
  record('impl_slot_start', 'ok');
  try {
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');

    // Global SSE
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    // Ensure CTX_ID and deployment
    if (!state.CTX_ID) {
      const data = await apiFetch('/ctx', { headers: bearerHeader() });
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
    }
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      await transitionContext('evaluation'); await sleep(300);
      await transitionContext('deployment');
      const ok = await waitFor(async () => String((await getContext())?.Phase || '').toLowerCase() === 'deployment', { timeout: 30000, interval: 800 });
      if (!ok) throw new Error('Context did not reach deployment');
    }

    // Create A -> evaluation
    const createA = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const aId = String(createA?.ID || createA?.Id || createA?.id || '');
    if (!aId) throw new Error('No Branch A ID');
    await apiFetch(`/ctx/${state.CTX_ID}/branch/${aId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'evaluation' }) });

    // Create B (do NOT patch)
    const createB = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
    const bId = String(createB?.ID || createB?.Id || createB?.id || '');
    if (!bId) throw new Error('No Branch B ID');

    // Check B's initial phase
    const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
    const arr = Array.isArray(list) ? list : (list?.Data || []);
    const b = (arr || []).find(x => String(x?.ID || x?.Id || x?.id || '') === bId);
    const bPhase = String((b?.Phase || b?.phase || '')).toLowerCase();

    record('impl_slot_result', 'ok', { aId, bId, bPhase });
    const pass = bPhase === 'implementation';
    record('impl_slot_verdict', pass ? 'ok' : 'err', { pass });
  } catch (e) {
    record('impl_slot_error', 'err', { message: e.message });
    log(`Implementation slot test error: ${e.message}`, 'err');
  } finally {
    try { await disconnectGlobal(); } catch {}
  }
}

async function runToolsByPhaseSurveyTest() {
  record('tools_phase_start', 'ok');
  try {
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');

    // 0) Global SSE and ensure CTX_ID
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000, interval: 300 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    if (!state.CTX_ID) {
      const data = await apiFetch('/ctx', { headers: bearerHeader() });
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
    }

    // 1) Ensure Context in deployment (branching requires deployment)
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      await transitionContext('evaluation'); await sleep(400);
      await transitionContext('deployment');
      const ok = await waitFor(async () => String((await getContext())?.Phase || '').toLowerCase() === 'deployment', { timeout: 30000, interval: 800 });
      if (!ok) throw new Error('Context did not reach deployment');
    }

    // 2) Global tools (Context = deployment)
    const globalTools = await getGlobalToolsList({ timeout: 20000 });
    const globalToolNames = (globalTools || []).map(t => t.name || t.Name).filter(Boolean).sort();
    record('tools_phase_global', 'ok', { phase: 'deployment', tools: globalToolNames });
    log(`Global tools (context=deployment): ${globalToolNames.length} tools`, 'ok');
    log(`Global tool names: ${globalToolNames.join(', ')}`, 'info');

    // Helper funcs
    async function ensureBranchIdFromCreate(resp) {
      let id = resp?.ID || resp?.Id || resp?.id || resp?.Branch?.ID || resp?.branch?.id || '';
      if (id) return String(id);
      const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
      const arr = Array.isArray(list) ? list : (list?.Data || []);
      const items = Array.isArray(arr) ? arr : [];
      if (!items.length) return '';
      const scored = items.map(b => {
        const u = Date.parse(b.UpdatedAt || b.updatedAt || b.Updated || b.updated || '') || 0;
        const c = Date.parse(b.CreatedAt || b.createdAt || b.Created || b.created || '') || 0;
        return { id: String(b.ID || b.Id || b.id || ''), score: Math.max(u, c) };
      }).filter(x => x.id);
      scored.sort((a, b) => b.score - a.score);
      return scored[0]?.id || '';
    }
    async function waitBranchPhase(id, phaseName, timeout = 20000) {
      const ok = await waitFor(async () => {
        const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
        const arr = Array.isArray(list) ? list : (list?.Data || []);
        const found = (arr || []).find(b => String(b?.ID || b?.Id || b?.id || '') === id);
        const ph = String((found?.Phase || found?.phase || '')).toLowerCase();
        return ph === phaseName.toLowerCase();
      }, { timeout, interval: 500 });
      if (!ok) throw new Error(`Branch ${id} did not reach phase ${phaseName}`);
    }

    // 3) Ensure single branch exists and is in evaluation
    const branchId = await getOrCreateSingleBranchId();
    await ensureBranchPhase(branchId, 'evaluation');
    await waitBranchPhase(branchId, 'evaluation', 25000);

    // 4) Connect branch SSE (evaluation) and collect tools
    await disconnectGlobal();
    await connectBranchSSEForId(branchId);
    const gotBranchEval = await waitFor(() => !!(state.branchSessions?.[branchId]?.sessionId), { timeout: 15000 });
    if (!gotBranchEval) throw new Error('Branch sessionId not received (evaluation)');
    const evalTools = await getBranchToolsListViaToolsList(branchId, { timeout: 20000 });
    const evalToolNames = (evalTools || []).map(t => t.name || t.Name).filter(Boolean).sort();
    record('tools_phase_branch_eval', 'ok', { branchId, phase: 'evaluation', tools: evalToolNames });
    log(`Branch tools (evaluation): ${evalToolNames.length} tools`, 'ok');
    log(`Branch (evaluation) tool names: ${evalToolNames.join(', ')}`, 'info');

    // 5) Promote branch -> deployment, reconnect, and collect tools (graceful skip if unavailable)
    let depToolNames = [];
    let deploymentAvailable = true;
    try {
      await apiFetch(`/ctx/${state.CTX_ID}/branch/${branchId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'deployment' }) });
      await waitBranchPhase(branchId, 'deployment', 30000);

      await disconnectBranchSession(branchId);
      await connectBranchSSEForId(branchId);
      const gotBranchDep = await waitFor(() => !!(state.branchSessions?.[branchId]?.sessionId), { timeout: 15000 });
      if (!gotBranchDep) throw new Error('Branch sessionId not received (deployment)');
      const depTools = await getBranchToolsListViaToolsList(branchId, { timeout: 20000 });
      depToolNames = (depTools || []).map(t => t.name || t.Name).filter(Boolean).sort();
      record('tools_phase_branch_deploy', 'ok', { branchId, phase: 'deployment', tools: depToolNames });
      log(`Branch tools (deployment): ${depToolNames.length} tools`, 'ok');
      log(`Branch (deployment) tool names: ${depToolNames.join(', ')}`, 'info');
    } catch (e) {
      deploymentAvailable = false;
      record('tools_phase_branch_deploy', 'skip', { reason: 'deployment_unavailable', error: e.message });
      log('Branch deployment unavailable; skipping deployment leg of survey', 'info');
    }

    // 6) Summarize notable developer tool presence
    const focus = ['get_connection_based_tools','update_connection_based_tool','get_connections','add_connection'];
    const summary = {
      global: Object.fromEntries(focus.map(n => [n, globalToolNames.includes(n)])),
      evaluation: Object.fromEntries(focus.map(n => [n, evalToolNames.includes(n)])),
      deployment: Object.fromEntries(focus.map(n => [n, depToolNames.includes(n)])),
      deploymentAvailable
    };
    record('tools_phase_summary', 'ok', summary);
    log(`Presence summary: ${JSON.stringify(summary)}`, 'ok');
  } catch (e) {
    record('tools_phase_error', 'err', { message: e.message });
    log(`Tools-by-phase survey error: ${e.message}`, 'err');
  } finally {
    try { await disconnectBranch(); } catch {}
    try { await disconnectGlobal(); } catch {}
  }
}

async function runSingleBranchEnforcementTest() {
  record('single_branch_enforcement_start', 'ok');
  try {
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');

    // Connect global SSE and ensure session
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000, interval: 300 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    // Ensure CTX_ID
    if (!state.CTX_ID) {
      const data = await apiFetch('/ctx', { headers: bearerHeader() });
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
    }

    // Ensure context in deployment
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      await transitionContext('evaluation'); await sleep(400);
      await transitionContext('deployment');
      const ok = await waitFor(async () => String((await getContext())?.Phase || '').toLowerCase() === 'deployment', { timeout: 30000, interval: 800 });
      if (!ok) throw new Error('Context did not reach deployment');
    }

    // Ensure exactly one branch exists (create if none)
    const existingId = await getOrCreateSingleBranchId();
    record('single_branch_existing_or_created', 'ok', { branchId: existingId });

    // Attempt to create a second branch; record whether enforcement is active
    let outcome = 'unknown';
    let detail = '';
    try {
      const resp = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { method: 'POST', headers: bearerHeader(), body: JSON.stringify({}) });
      const newId = resp?.ID || resp?.Id || resp?.id || null;
      record('single_branch_create_second', 'ok', { message: 'Second branch creation succeeded', branchId: newId });
      outcome = 'not_enforced';
      detail = `Second branch created (id=${newId || 'unknown'})`;
    } catch (e) {
      const msg = e?.message || '';
      const enforced = /HTTP 400/i.test(msg) && /only one branch is supported/i.test(msg);
      record('single_branch_create_second', enforced ? 'ok' : 'err', { message: msg });
      outcome = enforced ? 'enforced' : 'error';
      detail = msg;
    }

    // Verdict: pass with outcome annotation (either enforced or not_enforced)
    const passed = outcome === 'enforced' || outcome === 'not_enforced';
    record('single_branch_enforcement_verdict', passed ? 'ok' : 'err', { outcome, detail });
    log(`Single-branch enforcement: ${outcome.toUpperCase()} (${detail})`, passed ? 'ok' : 'err');
  } catch (e) {
    record('single_branch_enforcement_error', 'err', { message: e.message });
    log(`Single-branch enforcement test error: ${e.message}`, 'err');
  } finally {
    try { await disconnectGlobal(); } catch {}
  }
}

async function runPhaseToolDiffReport() {
  record('phase_tool_diff_start', 'ok');
  try {
    if (!state.MCP_SERVER || !state.AUTH_TOKEN) throw new Error('Missing MCP_SERVER or AUTH_TOKEN');

    // Global SSE and CTX_ID
    await connectGlobalSSE();
    const gotGlobal = await waitFor(() => !!state.globalSessionId, { timeout: 15000, interval: 300 });
    if (!gotGlobal) throw new Error('Global sessionId not received');

    if (!state.CTX_ID) {
      const data = await apiFetch('/ctx', { headers: bearerHeader() });
      const arr = Array.isArray(data) ? data : (data?.Data || []);
      const ids = (arr || []).map(x => x?.ID || x?.Id || x?.id).filter(Boolean);
      if (!ids.length) throw new Error('No contexts found');
      state.CTX_ID = String(ids[0]);
      setText('kv-ctx', state.CTX_ID);
      saveConfig();
    }

    // Ensure deployment
    let ctx = await getContext();
    let phase = String((ctx?.Phase || ctx?.phase || '')).toLowerCase();
    if (phase !== 'deployment') {
      await transitionContext('evaluation'); await sleep(400);
      await transitionContext('deployment');
      const ok = await waitFor(async () => String((await getContext())?.Phase || '').toLowerCase() === 'deployment', { timeout: 30000, interval: 800 });
      if (!ok) throw new Error('Context did not reach deployment');
    }

    // Global tool names
    const globalTools = await getGlobalToolsList({ timeout: 20000 });
    const globalNames = (globalTools || []).map(t => t.name || t.Name).filter(Boolean);

    // Ensure single branch in evaluation
    const branchId = await getOrCreateSingleBranchId();
    await ensureBranchPhase(branchId, 'evaluation');

    // Connect branch (eval) and capture tool names
    await disconnectGlobal();
    await connectBranchSSEForId(branchId);
    const gotBranchEval = await waitFor(() => !!(state.branchSessions?.[branchId]?.sessionId), { timeout: 15000 });
    if (!gotBranchEval) throw new Error('Branch sessionId not received (evaluation)');
    const evalTools = await getBranchToolsListViaToolsList(branchId, { timeout: 20000 });
    const evalNames = (evalTools || []).map(t => t.name || t.Name).filter(Boolean);

    // Promote to deployment and capture tool names (graceful skip if unavailable)
    let depNames = [];
    let deploymentAvailable = true;
    try {
      await apiFetch(`/ctx/${state.CTX_ID}/branch/${branchId}`, { method: 'PATCH', headers: bearerHeader(), body: JSON.stringify({ Phase: 'deployment' }) });
      const depReached = await waitFor(async () => {
        const list = await apiFetch(`/ctx/${state.CTX_ID}/branch`, { headers: bearerHeader() });
        const arr = Array.isArray(list) ? list : (list?.Data || []);
        const found = (arr || []).find(b => String(b?.ID || b?.Id || b?.id || '') === branchId);
        return String((found?.Phase || found?.phase || '')).toLowerCase() === 'deployment';
      }, { timeout: 30000, interval: 500 });
      if (!depReached) throw new Error('Branch did not reach deployment');

      await disconnectBranchSession(branchId);
      await connectBranchSSEForId(branchId);
      const gotBranchDep = await waitFor(() => !!(state.branchSessions?.[branchId]?.sessionId), { timeout: 15000 });
      if (!gotBranchDep) throw new Error('Branch sessionId not received (deployment)');
      const depTools = await getBranchToolsListViaToolsList(branchId, { timeout: 20000 });
      depNames = (depTools || []).map(t => t.name || t.Name).filter(Boolean);
    } catch (e) {
      deploymentAvailable = false;
      record('phase_tool_diff_deploy_leg', 'skip', { reason: 'deployment_unavailable', error: e.message });
      log('Phase Tool Diff: deployment leg skipped (unavailable)', 'info');
    }

    // Compute diffs (Global vs Eval always; Deploy if available)
    const toSet = arr => new Set(arr || []);
    const sGlobal = toSet(globalNames);
    const sEval = toSet(evalNames);
    const sDep = toSet(depNames);

    const diff = {
      evalOnlyVsGlobal: evalNames.filter(n => !sGlobal.has(n)).sort(),
      depOnlyVsGlobal: depNames.filter(n => !sGlobal.has(n)).sort(),
      addedInDepVsEval: depNames.filter(n => !sEval.has(n)).sort(),
      removedInDepVsEval: evalNames.filter(n => !sDep.has(n)).sort(),
      deploymentAvailable
    };

    record('phase_tool_diff_result', 'ok', {
      global: globalNames.sort(),
      evaluation: evalNames.sort(),
      deployment: depNames.sort(),
      diff
    });

    log(`Phase Tool Diff — Global(${globalNames.length}), Eval(${evalNames.length}), Deploy(${depNames.length})`, 'ok');
    log(`Eval-only vs Global: ${diff.evalOnlyVsGlobal.join(', ') || '(none)'}`, 'info');
    if (deploymentAvailable) {
      log(`Deploy-only vs Global: ${diff.depOnlyVsGlobal.join(', ') || '(none)'}`, 'info');
      log(`Added in Deploy vs Eval: ${diff.addedInDepVsEval.join(', ') || '(none)'}`, 'info');
      log(`Removed in Deploy vs Eval: ${diff.removedInDepVsEval.join(', ') || '(none)'}`, 'info');
    } else {
      log('Deployment diffs skipped (deployment unavailable)', 'info');
    }

    // Cleanup
    await disconnectBranchSession(branchId);
  } catch (e) {
    record('phase_tool_diff_error', 'err', { message: e.message });
    log(`Phase Tool Diff error: ${e.message}`, 'err');
  } finally {
    try { await disconnectGlobal(); } catch {}
  }
}

function downloadHarnessLog() {
  const payload = {
    at: new Date().toISOString(),
    config: { MCP_SERVER: state.MCP_SERVER, ORG_ID: state.ORG_ID, CTX_ID: state.CTX_ID },
    events: harnessEvents
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `mcp-workflow-log-${Date.now()}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  log('Downloaded workflow log JSON', 'ok');
}

/* UI wiring */
function renderConfig() {
  setText('kv-mcp', state.MCP_SERVER);
  setText('kv-org', state.ORG_ID);
  setText('kv-ctx', state.CTX_ID);
  setText('kv-auth', state.AUTH_TOKEN ? '••••••' : '');
  // Optional FM connection indicators
  const fmDomain = document.getElementById('kv-fm-domain');
  const fmDb = document.getElementById('kv-fm-db');
  const fmUser = document.getElementById('kv-fm-user');
  if (fmDomain) fmDomain.textContent = state.FM_DOMAIN || '';
  if (fmDb) fmDb.textContent = state.FM_DATABASE || '';
  if (fmUser) fmUser.textContent = state.FM_USERNAME ? '•'.repeat(4) + state.FM_USERNAME.slice(-2) : '';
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

/* Modal card to paste/edit config JSON and save to localStorage */
function openHarnessConfigModal() {
  // Remove any existing
  closeHarnessConfigModal();

  const overlay = document.createElement('div');
  overlay.id = 'harness-config-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:10000;display:flex;align-items:center;justify-content:center;';

  const card = document.createElement('div');
  card.style.cssText = 'background:#fff;border:1px solid #e9ecef;border-radius:8px;padding:16px;width:min(700px,90vw);max-height:80vh;overflow:auto;box-shadow:0 4px 20px rgba(0,0,0,0.2);';

  // Prefill with saved config or an example
  let prefill = '';
  try {
    const saved = localStorage.getItem('mcp-harness-config');
    if (saved) prefill = JSON.stringify(JSON.parse(saved), null, 2);
  } catch {}
  if (!prefill) {
    prefill = JSON.stringify({
      MCP_SERVER: "https://mcp.connect.claris.com/sse",
      AUTH_TOKEN: "paste_bearer_token_here",
      ORG_ID: "01",
      CTX_ID: "",
      SERVER: "your-filemaker-domain.example.com",
      USERNAME: "fm-user",
      PASSWORD: "fm-pass",
      DATABASE: "Empowered_Agents_MCP"
    }, null, 2);
  }

  card.innerHTML = `
    <h3 style="margin:0 0 8px 0;color:#495057;">Set Config (JSON)</h3>
    <p style="margin:0 0 12px 0;color:#6c757d;font-size:12px;">
      Paste the configuration JSON. It will be saved to localStorage and applied immediately.
    </p>
    <textarea id="hcfg-json" style="width:100%;height:260px;box-sizing:border-box;font-family:monospace;font-size:12px;border:1px solid #e9ecef;border-radius:4px;background:#f8f9fa;padding:8px;">${prefill}</textarea>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;">
      <button id="hcfg-cancel" class="secondary" type="button" style="background:#6c757d;border:1px solid #6c757d;color:#fff;padding:8px 12px;border-radius:4px;">Cancel</button>
      <button id="hcfg-load-saved" type="button" style="background:#6c757d;border:1px solid #6c757d;color:#fff;padding:8px 12px;border-radius:4px;">Load Saved</button>
      <button id="hcfg-apply" type="button" style="background:#495057;border:1px solid #495057;color:#fff;padding:8px 12px;border-radius:4px;">Apply & Save</button>
    </div>
  `;

  overlay.appendChild(card);
  document.body.appendChild(overlay);

  const textarea = card.querySelector('#hcfg-json');

  card.querySelector('#hcfg-cancel').onclick = () => closeHarnessConfigModal();
  card.querySelector('#hcfg-load-saved').onclick = () => {
    try {
      const saved = localStorage.getItem('mcp-harness-config');
      if (!saved) {
        log('No saved config found in localStorage', 'info');
        return;
      }
      textarea.value = JSON.stringify(JSON.parse(saved), null, 2);
      log('Loaded saved config into editor', 'ok');
    } catch (e) {
      log(`Failed to load saved config: ${e.message}`, 'err');
    }
  };
  card.querySelector('#hcfg-apply').onclick = () => {
    try {
      const cfg = JSON.parse(textarea.value);
      applyConfig(cfg);
      saveConfig();
      log('Config applied and saved', 'ok');
      closeHarnessConfigModal();
    } catch (e) {
      log(`Invalid JSON: ${e.message}`, 'err');
    }
  };

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeHarnessConfigModal();
  });
  document.addEventListener('keydown', function onKey(e) {
    if (e.key === 'Escape') {
      document.removeEventListener('keydown', onKey);
      closeHarnessConfigModal();
    }
  });
}

function closeHarnessConfigModal() {
  const el = document.getElementById('harness-config-overlay');
  if (el) el.remove();
}

window.addEventListener('DOMContentLoaded', () => {
  renderConfig();
  // Auto-load saved config if present so automation buttons work without manual steps
  loadConfig();

  // Config controls
  const btnSetCfg = document.getElementById('btn-set-config');
  if (btnSetCfg) btnSetCfg.onclick = () => openHarnessConfigModal();
  const btnLoadCfg = document.getElementById('btn-load-config');
  if (btnLoadCfg) btnLoadCfg.onclick = loadConfig;
  const btnSaveCfg = document.getElementById('btn-save-config');
  if (btnSaveCfg) btnSaveCfg.onclick = saveConfig;

  // Minimal tests
  const btnToolsByPhase = document.getElementById('btn-run-tools-by-phase');
  if (btnToolsByPhase) btnToolsByPhase.onclick = () => runToolsByPhaseSurveyTest().catch(e => log(e.message, 'err'));

  const btnStaleSession = document.getElementById('btn-run-stale-session');
  if (btnStaleSession) btnStaleSession.onclick = () => runStaleSessionInvalidationTest().catch(e => log(e.message, 'err'));

  const btnSingleBranch = document.getElementById('btn-run-single-branch');
  if (btnSingleBranch) btnSingleBranch.onclick = () => runSingleBranchEnforcementTest().catch(e => log(e.message, 'err'));

  const btnPhaseDiff = document.getElementById('btn-run-phase-diff');
  if (btnPhaseDiff) btnPhaseDiff.onclick = () => runPhaseToolDiffReport().catch(e => log(e.message, 'err'));

  const btnDownload = document.getElementById('btn-download-log');
  if (btnDownload) btnDownload.onclick = () => downloadHarnessLog();
});
