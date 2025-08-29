/*
  =============================================================================
  MCP Client (Web UI)
  -----------------------------------------------------------------------------
  This file implements the entire front-end runtime for the MCP client:
    - REST helpers for context and branch management
    - Overview matrix rendering (Git-like tracks + drag-and-drop)
    - Bottom Tools Drawer (context-scoped tools via SSE session)
    - SSE connection and JSON-RPC tool invocation
    - Tool inspector, schemas, results, and editor flows
    - Toasts, modals, logging, and utility helpers

  Notes about structure:
    - Overview uses only transition_context MCP tool for moves (see onPromoteContext)
    - Branch rendering is Git-like: each parent row has a main line; branches ride a darker track
    - Drawer opens per context; if available, uses that context’s SSE + Static token
    - Discovered tools live in discoveredTools (global) and drawerTools (context-scoped)
    - Drag-and-drop has guardrails based on phase and tool availability

  Conventions:
    - Liberal comments explain intent to aid future maintenance
    - Keep search/replace patches small; prefer adding comments over refactors here
  =============================================================================
*/
// Phase policy (centralized phase/tool rules)
import { DEV_TOOLS as POLICY_DEV_TOOLS, effectivePhase, isDevTool, shouldShowDevTool } from './policy/phasePolicy.js';
// Save Point!!
// MCP Client Global Variables
let MCP_SERVER = null;
let AUTH_TOKEN = null;
let AUTH_TYPE = 'Bearer'; // Default to Bearer
let CLIENT_PHASE = 'evaluation';
const VALID_PHASES = ['implementation','evaluation','deployment','maintenance'];
const OVERVIEW_PHASES = ['implementation','evaluation','maintenance','deployment'];
let eventSource = null;
let isInitialized = false;
// Context/Org identifiers (used by upcoming REST features)
let ORG_ID = null;
let CTX_ID = null;

// Drag-and-drop state
let dragState = { type: null, ctxId: null, branchId: null, phase: null, hasBranch: false };

// DnD debug switch and logger
const DEBUG_DND = false;
function dndLog(...args) {
  if (DEBUG_DND) {
    console.log('[DND]', ...args);
    try {
      const [msg, ...rest] = args;
      const data = rest.length === 1 ? rest[0] : (rest.length > 1 ? rest : null);
      enhancedLog('DEBUG', 'DND', String(msg), data);
    } catch {}
  }
}

// Enhanced Logging System for Debugging and Call Pattern Analysis
const LOG_LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
const LOG_CATEGORIES = ['SSE', 'API', 'TOOLS', 'DRAWER', 'OVERVIEW', 'PHASE', 'DND', 'CALLS', 'ANALYSIS'];
let currentLogLevel = LOG_LEVELS.DEBUG;
let logBuffer = [];
const MAX_LOG_ENTRIES = 1000;

function enhancedLog(level, category, message, data = null) {
  if (LOG_LEVELS[level] < currentLogLevel) return;
  
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    category,
    message,
    data: data ? (typeof data === 'string' ? data : JSON.stringify(data, null, 2)) : null,
    stack: new Error().stack.split('\n').slice(2, 5).join('\n'), // Skip enhancedLog and caller
    id: `${level}-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`
  };
  
  logBuffer.push(entry);
  if (logBuffer.length > MAX_LOG_ENTRIES) {
    logBuffer.shift();
  }
  
  // Also log to console for immediate debugging
  const consoleMethod = level === 'ERROR' ? 'error' : level === 'WARN' ? 'warn' : 'log';
  const consoleMsg = `[${category}] ${message}`;
  if (data) {
    console[consoleMethod](consoleMsg, data);
  } else {
    console[consoleMethod](consoleMsg);
  }
  
  // Update UI log (use existing logMessage for now, will enhance later)
  try {
    const displayMsg = data ? `${message}\n${typeof data === 'string' ? data : JSON.stringify(data, null, 2)}` : message;
    logMessage(`[${category}] ${displayMsg}`, level.toLowerCase());
  } catch (e) {
    // Fallback if logMessage fails
    console.error('Failed to update UI log:', e);
  }
}

// Call tracking utilities
const callTracker = new Map();

function trackCall(functionName, args = {}) {
  const callId = `${functionName}-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;
  const stack = new Error().stack.split('\n').slice(2, 6);
  
  callTracker.set(callId, {
    function: functionName,
    args,
    stack,
    startTime: performance.now(),
    children: []
  });
  
  enhancedLog('DEBUG', 'CALLS', `→ ${functionName}`, {
    callId,
    args: Object.keys(args).length > 0 ? args : undefined,
    calledFrom: stack[0]?.trim()
  });
  
  return callId;
}

function endCall(callId, result = null) {
  const call = callTracker.get(callId);
  if (call) {
    call.duration = performance.now() - call.startTime;
    call.result = result;
    
    enhancedLog('DEBUG', 'CALLS', `← ${call.function}`, {
      callId,
      duration: `${call.duration.toFixed(2)}ms`,
      success: result !== null && result !== false
    });
    
    callTracker.delete(callId);
  }
  return result;
}

// Legacy debug function (now redirects to enhanced logging)
function debugLog(message, data = null) {
  enhancedLog('DEBUG', 'LEGACY', message, data);
}

// Helper function to get authorization header
function getAuthHeader() {
  if (AUTH_TYPE === 'Static') {
    return `Static ${AUTH_TOKEN}`;
  }
  return `Bearer ${AUTH_TOKEN}`;
}

 // REST base and helper for MCP REST API
const MCP_BASE = () => (MCP_SERVER || '').replace('/sse', '');
// Simple GET request de-duplication and short-lived cache
const __apiPending = new Map();
const __apiCache = new Map(); // key -> { ts, data }
const API_CACHE_TTL_MS = 800;
async function apiFetch(path, opts = {}) {
  if (!MCP_SERVER || !AUTH_TOKEN) {
    throw new Error('Client not initialized or missing auth');
  }
  const url = `${MCP_BASE()}${path}`;
  const method = (opts.method || 'GET').toUpperCase();
  const headers = {
    'Authorization': getAuthHeader(),
    ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    ...(opts.headers || {})
  };

  // Only de-duplicate/cache safe idempotent GETs
  const isGET = method === 'GET';
  const key = isGET ? `${method} ${url}` : null;

  // Serve from very-short-lived cache
  if (isGET && __apiCache.has(key)) {
    const { ts, data } = __apiCache.get(key) || {};
    if (ts && (Date.now() - ts) < API_CACHE_TTL_MS) {
      enhancedLog('DEBUG', 'API', `CACHE HIT ${method} ${path}`);
      return Promise.resolve(data);
    } else {
      __apiCache.delete(key);
    }
  }

  // Coalesce concurrent identical GETs
  if (isGET && __apiPending.has(key)) {
    enhancedLog('DEBUG', 'API', `DEDUP PENDING ${method} ${path}`);
    return __apiPending.get(key);
  }

  const exec = (async () => {
    const response = await fetch(url, { ...opts, method, headers });
    const text = await response.text();

    if (!response.ok) {
      const msg = text || response.statusText;
      logMessage(`API ${method} ${path} failed: HTTP ${response.status} ${msg}`, 'error');
      throw new Error(`HTTP ${response.status}: ${msg}`);
    }

    // Try JSON first, fall back to raw text, allow 204 with null
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    logMessage(`API ${method} ${path} succeeded`, 'success');

    // Populate cache for GETs
    if (isGET) {
      __apiCache.set(key, { ts: Date.now(), data });
      // Trim cache occasionally
      if (__apiCache.size > 100) {
        for (const [k, v] of __apiCache.entries()) {
          if (Date.now() - (v?.ts || 0) > API_CACHE_TTL_MS) __apiCache.delete(k);
        }
      }
    }
    return data;
  })();

  if (isGET) {
    __apiPending.set(key, exec);
    exec.finally(() => { __apiPending.delete(key); }).catch(() => {});
  }

  return exec;
}
// Expose for quick manual testing
window.apiFetch = apiFetch;
window.MCP_BASE = MCP_BASE;

/* Overview Matrix helpers (REST-by-id, no reliance on CTX_ID global) */
function patchContextPhase(ctxId, phase) {
  return apiFetch(`/ctx/${ctxId}`, { method: 'PATCH', body: JSON.stringify({ Phase: String(phase) }) });
}
function createBranchForContext(ctxId) {
  return apiFetch(`/ctx/${ctxId}/branch`, { method: 'POST', body: JSON.stringify({}) });
}
function patchBranchPhaseForContext(ctxId, branchId, phase) {
  return apiFetch(`/ctx/${ctxId}/branch/${branchId}`, { method: 'PATCH', body: JSON.stringify({ Phase: String(phase) }) });
}

/* Simple view router */
let APP_VIEW = 'overview'; // future: 'context', 'branch'
async function renderApp() {
  try {
    if (APP_VIEW === 'overview') {
      await renderOverviewMatrix();
    } else {
      await renderOverviewMatrix();
    }
  } catch (e) {
    logMessage(`Render error: ${e.message}`, 'error');
  }
}

/* Overview Matrix (4 columns: Implementation, Evaluation, Maintenance, Deployment) */
/**
 * Render the Overview matrix:
 * - Fetch contexts, details, and branches
 * - Build one row per parent context (branch contexts render under their parent)
 * - Insert an SVG layer per-row to draw Git-like tracks and nodes
 * - Enable drag-and-drop between phase cells with guardrails
 */
async function renderOverviewMatrix() {
  const callId = trackCall('renderOverviewMatrix');
  const host = document.getElementById('content-area');
  if (!host) {
    return endCall(callId, false);
  }
  if (window.__renderOverviewBusy) {
    window.__renderOverviewPending = true;
    return endCall(callId, false);
  }
  window.__renderOverviewBusy = true;
  try { host.innerHTML = '<div class="loading">Loading overview…</div>'; } catch {}
  try { enhancedLog('DEBUG','OVERVIEW','render start'); } catch {}

  // Fetch normalized list of contexts
  const ctxList = await listContexts();
  const items = Array.isArray(ctxList) ? ctxList : (ctxList?.Data || []);
  const ids = (items || []).map(c => c?.id || c?.ID || c?.Id).filter(Boolean);

  // Fetch details and branches for each context
  const details = await Promise.all(ids.map(id => apiFetch(`/ctx/${id}`)));
  const branches = await Promise.all(ids.map(id => apiFetch(`/ctx/${id}/branch`)));

  const phases = OVERVIEW_PHASES;

  // Header row (phase labels)
  const header = `
    <div class="overview-grid overview-head">
      ${phases.map(p => `<div class="phase-head">${p.charAt(0).toUpperCase() + p.slice(1)}</div>`).join('')}
    </div>
  `;

  // Compute set of branch context IDs for quick lookup (branchId -> parent)
  const branchIdSet = new Set();
  branches.forEach(payload => {
    const arr = Array.isArray(payload) ? payload : (payload?.Data || []);
    (Array.isArray(arr) ? arr : []).forEach(b => {
      const id = b?.ID || b?.Id || b?.id;
      if (id) branchIdSet.add(String(id));
    });
  });

  // Body: one container per context so we can draw an SVG track behind it
  let body = `<div class="overview-body">`;

  details.forEach((ctx, idx) => {
    const ctxId = ctx?.ID || ctx?.Id || ctx?.id;
    const phase = (ctx?.Phase || ctx?.phase || '').toString().toLowerCase() || 'unknown';
    const name = ctx?.Name || 'Context';
    const isBranchRow = branchIdSet.has(String(ctxId));
    if (isBranchRow) {
      // Skip rows for branch contexts; they will be shown under their parent
      return;
    }

    // Normalize this context’s branches
    const rawBranches = Array.isArray(branches[idx]) ? branches[idx] : (branches[idx]?.Data || []);
    const ctxBranches = Array.isArray(rawBranches) ? rawBranches : [];
    const hasAnyBranch = ctxBranches.length > 0;
    const hasImplBranch = ctxBranches.some(b => String(b?.Phase || b?.phase || '').toLowerCase() === 'implementation');

    // Context actions: drag-and-drop only (no phase move buttons)
    const actions = [];
    if (phase === 'deployment' && !hasAnyBranch) {
      actions.push(`<button onclick="onCreateBranch('${ctxId}')">Create Branch</button>`);
    }

    const ctxDraggable = canDragContext(phase, hasAnyBranch);
    const ctxDragAttrs = ctxDraggable ? `draggable="true" ondragstart="startContextDrag('${ctxId}','${phase}', ${hasAnyBranch ? 'true' : 'false'}, event)"` : '';
    dndLog('render ctx card', { ctxId, phase, hasAnyBranch, ctxDraggable });
    const cardHtml = `
      <div class="ctx-card${ctxDraggable ? '' : ' not-draggable'}" ${ctxDragAttrs}>
        <div class="ctx-card-head" data-open-drawer="${ctxId}">${name}</div>
        ${actions.length ? `<div class="ctx-actions">${actions.join('')}</div>` : ''}
        <div class="card-footer">
          <div class="ctx-id-pill id-pill">${ctxId}</div>
          <button class="trash-btn" title="Delete context" onclick="onDeleteContext('${ctxId}')">
            <span class="trash-icon" aria-hidden="true">🗑</span>
          </button>
        </div>
      </div>
    `;

    // Build a per-row grid; only the active phase cell gets the card
    // Also place the branch card (if any) into the cell matching its current phase
    // Prepare minimal branch card (no dropdown/save) so the branch line can pass through it
    let branchCardHtml = '';
    let branchPhase = '';
    if (hasAnyBranch) {
      const arr = Array.isArray(rawBranches) ? rawBranches : [];
      const b0 = arr[0] || null;
      const bId = b0?.ID || b0?.Id || b0?.id;
      branchPhase = (b0?.Phase || b0?.phase || '').toString().toLowerCase();
      if (bId) {
        const branchDraggable = canDragBranch(branchPhase);
        const branchDragAttrs = branchDraggable ? `draggable="true" ondragstart="startBranchDrag('${ctxId}','${bId}','${branchPhase}', event)"` : '';
        dndLog('render branch card', { parentCtxId: ctxId, branchId: bId, branchPhase, branchDraggable });
        branchCardHtml = `
          <div class="branch-card${branchDraggable ? '' : ' not-draggable'}" data-branch-id="${bId}" ${branchDragAttrs}>
            <div class="ctx-card-head" data-open-drawer="${ctxId}" data-branch-id="${bId}" data-branch-phase="${branchPhase}" title="Open tools for this context (branch)">MCP Context (Branch)</div>
            <div class="card-footer">
              <div class="ctx-id-pill id-pill" data-open-drawer="${ctxId}" data-branch-id="${bId}" data-branch-phase="${branchPhase}" title="Open tools for this context (branch)">${bId}</div>
              <button class="trash-btn" title="Delete branch" onclick="onDeleteBranch('${ctxId}','${bId}')">
                <span class="trash-icon" aria-hidden="true">🗑</span>
              </button>
            </div>
          </div>
        `;
      }
    }

    let rowGrid = `<div class="overview-grid overview-row-grid">`;
    phases.forEach(p => {
      let cellContent = '';
      if (p === phase) cellContent += cardHtml;
      if (branchCardHtml && p === branchPhase) cellContent += branchCardHtml;
      rowGrid += `<div class="phase-cell" data-phase="${p}" data-ctx="${ctxId}" ondragover="onDragOverPhaseCell(event)" ondragleave="onDragLeavePhaseCell(event)" ondrop="onDropPhaseCell(event)">${cellContent}</div>`;
    });
    rowGrid += `</div>`;

    body += `
      <div class="overview-row" data-ctx="${ctxId}" data-phase="${phase}" data-has-branch="${hasAnyBranch ? '1' : '0'}" data-is-branch="${isBranchRow ? '1' : '0'}">
        <svg class="row-graph" aria-hidden="true"></svg>
        ${rowGrid}
      </div>
    `;
  });

  body += `</div>`;

  host.innerHTML = header + body;

  // Draw the horizontal track and dots for each row
  drawOverviewGraphs();
  try { enhancedLog('DEBUG','OVERVIEW','render complete', { rowCount: document.querySelectorAll('.overview-row').length }); } catch {}
  
  // Release render lock and schedule any pending re-render
  window.__renderOverviewBusy = false;
  if (window.__renderOverviewPending) {
    window.__renderOverviewPending = false;
    setTimeout(() => { try { renderOverviewMatrix(); } catch {} }, 50);
  }
  return endCall(callId, true);
}

/**
 * Draw per-row Git-like graphs:
 * - Main line (light) runs edge-to-edge at the context card's vertical center
 * - Branch line (dark) runs below and through the branch card (if present)
 * - Dots at each phase center; z-order ensures the main line sits on top at intersections
 */
function drawOverviewGraphs() {
  const rows = document.querySelectorAll('.overview-row');
  const ns = 'http://www.w3.org/2000/svg';

  rows.forEach(row => {
    const svg = row.querySelector('svg.row-graph');
    const grid = row.querySelector('.overview-row-grid');
    if (!svg || !grid) return;

    const rowRect = row.getBoundingClientRect();
    const width = row.clientWidth;
    const height = Math.max(0, row.clientHeight);

    svg.setAttribute('width', width);
    svg.setAttribute('height', height);
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);

    while (svg.firstChild) svg.removeChild(svg.firstChild);

    const cells = Array.from(grid.querySelectorAll('.phase-cell'));
    if (!cells.length) return;

    // y-position: center of context card if present; otherwise center of first cell
    let yMain = height / 2;
    const ctxCard = row.querySelector('.ctx-card');
    if (ctxCard) {
      const r = ctxCard.getBoundingClientRect();
      yMain = (r.top - rowRect.top) + (r.height / 2);
    } else {
      const c0 = cells[0].getBoundingClientRect();
      yMain = (c0.top - rowRect.top) + (c0.height / 2);
    }

    // x centers for each phase cell
    const centersX = cells.map(cell => {
      const cr = cell.getBoundingClientRect();
      return (cr.left - rowRect.left) + (cr.width / 2);
    });
    dndLog('row graph init', { ctxId: row.getAttribute('data-ctx'), yMain, height });

    // If this row represents a branch context, do not draw its own track;
    // it should ride on the parent's branch line.
    const isBranchRow = row.getAttribute('data-is-branch') === '1';
    if (isBranchRow) {
      return;
    }

    // Branch track (Git-like) if any branch exists for this context
    const hasBranch = row.getAttribute('data-has-branch') === '1';
    if (hasBranch) {
      // Start and rejoin points on the main line
      const xStart = centersX[0]; // Implementation column center
      const xJoin = centersX[centersX.length - 1]; // Deployment column center
      const rCurve = 28;

      // Prefer to route the branch through the actual branch card's vertical center
      let yBranch;
      const branchEl = row.querySelector('.branch-card');
      if (branchEl) {
        const br = branchEl.getBoundingClientRect();
        yBranch = (br.top - rowRect.top) + (br.height / 2);
        dndLog('branch y via card', { ctxId: row.getAttribute('data-ctx'), yMain, yBranch });
      } else {
        // Fallback: place branch line clearly below main line
        yBranch = Math.min(height - 16, yMain + 72);
        dndLog('branch y fallback', { ctxId: row.getAttribute('data-ctx'), yMain, yBranch });
      }

      // Path: drop from main to branch Y, travel across phases, then curl back to the main line
      const d =
        `M ${xStart} ${yMain}` +
        ` C ${xStart} ${yMain + rCurve}, ${xStart} ${yBranch - rCurve}, ${xStart} ${yBranch}` +
        ` L ${xJoin} ${yBranch}` +
        ` C ${xJoin} ${yBranch - rCurve}, ${xJoin} ${yMain + rCurve}, ${xJoin} ${yMain}`;

      const branchPath = document.createElementNS(ns, 'path');
      branchPath.setAttribute('d', d);
      branchPath.setAttribute('class', 'graph-line-branch');
      svg.appendChild(branchPath);

      // Branch nodes at each phase along the branch track
      centersX.forEach(x => {
        const n = document.createElementNS(ns, 'circle');
        n.setAttribute('cx', x);
        n.setAttribute('cy', yBranch);
        n.setAttribute('r', 6);
        n.setAttribute('class', 'graph-node-branch');
        svg.appendChild(n);
      });
    }

    // Main line: edge-to-edge (draw after branch so it renders on top at intersections)
    const main = document.createElementNS(ns, 'path');
    main.setAttribute('d', `M 0 ${yMain} L ${width} ${yMain}`);
    main.setAttribute('class', 'graph-line-main');
    svg.appendChild(main);

    // Dots at each phase (on top)
    centersX.forEach(x => {
      const dot = document.createElementNS(ns, 'circle');
      dot.setAttribute('cx', x);
      dot.setAttribute('cy', yMain);
      dot.setAttribute('r', 6);
      dot.setAttribute('class', 'graph-node');
      svg.appendChild(dot);
    });
  });

  // Redraw on resize (debounced)
  if (!window.__overviewGraphResizeBound) {
    let t = null;
    window.addEventListener('resize', () => {
      clearTimeout(t);
      t = setTimeout(drawOverviewGraphs, 120);
    });
    window.__overviewGraphResizeBound = true;
  }
}

function renderBranchLine(ctxId, branchPayload) {
  // Branch card UI removed; branch is now represented by the Git-like track only.
  return '';
}

/* Drag-and-drop helpers and handlers */
/**
 * Determine if there are any globally-available connection tools.
 * This is used as a coarse gate for drag-and-drop rules (e.g., moving to deployment).
 * Drawer-scoped tools (per-context) are handled separately for the bottom drawer.
 */
function hasConnectionToolsGlobal() {
  try {
    // Global tools discovered via SSE
    const all = Array.isArray(discoveredTools) ? discoveredTools : [];
    const nonDev = all.filter(t => !DEVELOPER_TOOL_NAMES.includes((t.name || t.Name)));
    const enabled = nonDev.filter(t => (t.Enabled !== false));

    // Also consider context-scoped drawer tools (e.g., REST list for deployment contexts)
    const drawerAll = Array.isArray(drawerTools) ? drawerTools : [];
    const drawerNonDev = drawerAll.filter(t => !DEVELOPER_TOOL_NAMES.includes((t.name || t.Name)));
    const drawerEnabled = drawerNonDev.filter(t => (t.Enabled !== false));

    // FM-provided tools dataset (if any)
    const fmCount = Array.isArray(fmToolsData) ? fmToolsData.length : 0;

    dndLog('hasConnectionToolsGlobal', {
      discoveredCount: all.length,
      connectionToolsCount: nonDev.length,
      enabledConnectionToolsCount: enabled.length,
      drawerCount: drawerAll.length,
      drawerConnectionToolsCount: drawerNonDev.length,
      drawerEnabledConnectionToolsCount: drawerEnabled.length,
      fmToolsCount: fmCount,
      names: nonDev.map(t => t.name || t.Name),
      drawerNames: drawerNonDev.map(t => t.name || t.Name)
    });

    if (enabled.length > 0) return true;
    if (drawerEnabled.length > 0) return true;
    if (fmCount > 0) return true;
    return false;
  } catch (e) {
    dndLog('hasConnectionToolsGlobal error', e.message);
    return false;
  }
}

/**
 * Return whether a context in a given phase can be dragged.
 * Rules:
 * - deployment: only draggable if it has no branch (else it's "frozen")
 * - implementation/evaluation: draggable to the other and to deployment (with tool guardrails)
 */
function canDragContext(ctxPhase, hasBranch) {
  const p = (ctxPhase || '').toLowerCase();
  let ok = false;
  if (p === 'deployment') ok = !hasBranch; // only when no branch exists
  else if (p === 'implementation') ok = true;   // can move to evaluation or deployment
  else if (p === 'evaluation') ok = true;       // can move to implementation or deployment
  dndLog('canDragContext?', { phase: p, hasBranch, ok });
  return ok;
}

function allowedDropsForContext(ctxPhase, hasBranch) {
  const p = (ctxPhase || '').toLowerCase();
  let base = [];
  if (p === 'deployment') {
    base = hasBranch ? [] : ['implementation', 'evaluation'];
  } else if (p === 'implementation') {
    base = ['evaluation', 'deployment'];
  } else if (p === 'evaluation') {
    base = ['implementation', 'deployment'];
  } else {
    base = [];
  }
  // If no connection tools are available, disallow targeting deployment
  if (!hasConnectionToolsGlobal()) {
    base = base.filter(x => x !== 'deployment');
  }
  return base;
}

function canDragBranch(branchPhase) {
  const p = (branchPhase || '').toLowerCase();
  // In implementation, require at least one connection tool available
  // If tools are not yet discovered, proactively trigger discovery and provisionally allow drag.
  let ok = true;
  if (p === 'implementation') {
    const haveTools = hasConnectionToolsGlobal();
    if (!haveTools) {
      dndLog('canDragBranch: no connection tools detected; triggering discovery and provisionally allowing drag');
      try { discoverTools(); } catch {}
      ok = true; // allow drag, enforce again on drop
    }
  }
  dndLog('canDragBranch?', { phase: p, ok });
  // Other phases allowed
  return ok;
}

function startContextDrag(ctxId, phase, hasBranch, event) {
  if (!canDragContext(phase, hasBranch)) {
    dndLog('startContextDrag blocked', { ctxId, phase, hasBranch });
    if (event && event.preventDefault) event.preventDefault();
    return false;
  }
  dragState = { type: 'context', ctxId, branchId: null, phase: (phase || '').toLowerCase(), hasBranch: !!hasBranch };
  dndLog('startContextDrag', dragState);
  try { event.dataTransfer.effectAllowed = 'move'; } catch {}
  return true;
}

function startBranchDrag(ctxId, branchId, branchPhase, event) {
  if (!canDragBranch(branchPhase)) {
    dndLog('startBranchDrag blocked', { ctxId, branchId, phase: branchPhase });
    if (event && event.preventDefault) event.preventDefault();
    return false;
  }
  dragState = { type: 'branch', ctxId, branchId, phase: (branchPhase || '').toLowerCase(), hasBranch: false };
  dndLog('startBranchDrag', dragState);
  try { event.dataTransfer.effectAllowed = 'move'; } catch {}
  return true;
}

function onDragOverPhaseCell(event) {
  event.preventDefault();
  const el = event.currentTarget;
  const targetPhase = (el?.dataset?.phase || '').toLowerCase();
  let allowed = [];

  if (dragState.type === 'context') {
    allowed = allowedDropsForContext(dragState.phase, dragState.hasBranch);
  } else if (dragState.type === 'branch') {
    // Branch drops follow general phase validity; refine if needed later
    allowed = VALID_PHASES.slice();
  }

  let isAllowed = allowed.includes(targetPhase);
  if (el && el.classList) {
    if (isAllowed) {
      el.classList.add('drag-over');
    } else {
      el.classList.remove('drag-over');
    }
  }
  try { event.dataTransfer.dropEffect = isAllowed ? 'move' : 'none'; } catch {}
  dndLog('dragover cell', { targetPhase: el?.dataset?.phase, ctxId: el?.dataset?.ctx, dragState, allowed, isAllowed });
}

function onDragLeavePhaseCell(event) {
  const el = event.currentTarget;
  if (el && el.classList) el.classList.remove('drag-over');
  dndLog('dragleave cell', { targetPhase: el?.dataset?.phase, ctxId: el?.dataset?.ctx });
}

/**
 * Handle a drop onto a phase cell.
 * - Enforces "same row" rule for contexts and branches
 * - Validates allowed target phases
 * - Uses MCP tool (transition_context) for contexts and REST PATCH for branches
 */
async function onDropPhaseCell(event) {
  event.preventDefault();
  const el = event.currentTarget;
  if (el && el.classList) el.classList.remove('drag-over');

  const targetPhase = (el.dataset.phase || '').toLowerCase();
  const ctxId = el.dataset.ctx || '';
  dndLog('drop on cell', { targetPhase, ctxId, dragState });

  if (!dragState.type) return;

  try {
    if (dragState.type === 'context') {
      // Only allow drops within the same row/context
      if (dragState.ctxId !== ctxId) {
        dndLog('drop rejected: different row', { dragCtxId: dragState.ctxId, targetCtxId: ctxId });
        showToast('Cannot drop on a different context row', 'error', 1500);
        return;
      }
      const allowed = allowedDropsForContext(dragState.phase, dragState.hasBranch);
      dndLog('allowed drops for context', { from: dragState.phase, hasBranch: dragState.hasBranch, allowed, targetPhase });

      // Dragging deployment → deployment no longer creates a branch (disabled)

      if (!allowed.includes(targetPhase) || targetPhase === dragState.phase) {
        dndLog('drop rejected: not allowed', { targetPhase });
        showToast('Drop not allowed for this phase', 'error', 1500);
        return;
      }
      await window.onPromoteContext(dragState.ctxId, targetPhase);
      dndLog('context moved', { ctxId: dragState.ctxId, to: targetPhase });
    } else if (dragState.type === 'branch') {
      // Only allow drops within the parent context row
      if (dragState.ctxId !== ctxId) {
        dndLog('drop rejected: branch onto different parent', { dragCtxId: dragState.ctxId, targetCtxId: ctxId });
        showToast('Cannot drop branch onto a different parent', 'error', 1500);
        return;
      }
      if (targetPhase === dragState.phase) {
        dndLog('drop ignored: same phase', { targetPhase });
        showToast('Already in that phase', 'info', 1200);
        return;
      }
      // Only enforce connection tools requirement when targeting deployment
      if (dragState.phase === 'implementation' && targetPhase === 'deployment' && !hasConnectionToolsGlobal()) {
        dndLog('drop rejected: branch has no connection tools for deployment', { branchId: dragState.branchId });
        showToast('Branch cannot move to deployment: no connection tools available', 'error', 1800);
        return;
      }
      await patchBranchPhaseForContext(dragState.ctxId, dragState.branchId, targetPhase);
      dndLog('branch moved', { branchId: dragState.branchId, to: targetPhase });
      showToast(`Branch ${dragState.branchId} → ${targetPhase}`, 'success', 1500);
    }
  } catch (e) {
    dndLog('drop error', e);
    showToast(`Move failed: ${e.message}`, 'error');
  } finally {
    dragState = { type: null, ctxId: null, branchId: null, phase: null, hasBranch: false };
    renderApp();
  }
}

function ensureModeSwitcher() {
  // deprecated: top-right Overview/Tools toggle removed
}

/* Delete confirm modal and REST deletes */
/**
 * Show a confirm dialog for deleting a context or branch.
 * - Type "delete" to enable the button
 * - Uses global REST endpoints to delete (context) or context-scoped branch delete
 */
function openConfirmDeleteModal(kind, ctxId, branchId = '') {
  // Remove any existing
  const existing = document.getElementById('confirm-delete-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'confirm-delete-overlay';
  overlay.className = 'modal-overlay';

  const title = kind === 'context' ? 'Delete Context' : 'Delete Branch';
  const desc = kind === 'context'
    ? `This will permanently delete context ${ctxId}.`
    : `This will permanently delete branch ${branchId} from context ${ctxId}.`;

  const card = document.createElement('div');
  card.className = 'modal-card';
  card.innerHTML = `
    <h3 style="margin:0 0 8px 0;color:#495057;">${title}</h3>
    <p style="margin:0 0 12px 0;color:#6c757d;font-size:12px;">${desc}</p>
    <p style="margin:0 0 8px 0;color:#6c757d;font-size:12px;">Type <code>delete</code> to confirm.</p>
    <input id="confirm-delete-input" type="text" placeholder="delete" style="width:100%;padding:8px;border:1px solid #ced4da;border-radius:4px;margin-bottom:12px;">
    <div class="modal-actions">
      <button id="confirm-delete-cancel" class="secondary" type="button">Cancel</button>
      <button id="confirm-delete-apply" type="button" disabled>Delete</button>
    </div>
  `;
  overlay.appendChild(card);
  document.body.appendChild(overlay);

  const input = card.querySelector('#confirm-delete-input');
  const btnApply = card.querySelector('#confirm-delete-apply');
  const btnCancel = card.querySelector('#confirm-delete-cancel');

  const updateBtn = () => { btnApply.disabled = (input.value.trim().toLowerCase() !== 'delete'); };
  input.addEventListener('input', updateBtn);
  // Autofocus the delete confirmation field so the user can type immediately
  try { input.focus(); input.select(); } catch (e) { setTimeout(() => { try { input.focus(); input.select(); } catch {} }, 0); }
  updateBtn();

  btnCancel.onclick = () => overlay.remove();
  btnApply.onclick = async () => {
    btnApply.disabled = true;
    try {
      if (kind === 'context') {
        // Read details (for logging only)
        let ctxDetails = null;
        try { ctxDetails = await apiFetch(`/ctx/${ctxId}`); } catch {}
        const phase = (ctxDetails?.Phase || ctxDetails?.phase || '').toString().toLowerCase();

        // Always use the global /ctx/{id} DELETE (Bearer auth) — matches Postman behavior
        // Deleting context via global /ctx path
        logMessage(`Deleting context ${ctxId} via /ctx/${ctxId}`, 'info');
        await apiFetch(`/ctx/${ctxId}`, { method: 'DELETE' });

        showToast(`Context ${ctxId} deleted`, 'success', 1800);
      } else {
        await apiFetch(`/ctx/${ctxId}/branch/${branchId}`, { method: 'DELETE' });
        showToast(`Branch ${branchId} deleted`, 'success', 1800);
      }
      overlay.remove();
      renderApp();
    } catch (e) {
      showToast(`Delete failed: ${e.message}`, 'error', 3000);
      btnApply.disabled = false;
    }
  };

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove();
  });
}

window.onDeleteContext = (ctxId) => openConfirmDeleteModal('context', ctxId);
window.onDeleteBranch = (ctxId, branchId) => openConfirmDeleteModal('branch', ctxId, branchId);

/* UI actions exposed */
window.onPromoteContext = async (ctxId, targetPhase) => {
  try {
    const phase = (targetPhase || '').toString().toLowerCase() || 'deployment';
    // Prefer using the transition_context tool; fallback to deploy_context when targeting deployment
    const params = { Phase: phase, ContextId: ctxId, ContextID: ctxId, ID: ctxId };
    let res = await callToolAndWait('transition_context', params);
    if (!res || res.error) {
      if (phase === 'deployment') {
        res = await callToolAndWait('deploy_context', { ContextId: ctxId, ContextID: ctxId, ID: ctxId });
        if (res && res.error) throw new Error(res.error.message || 'deploy_context failed');
      } else {
        throw new Error((res && res.error && res.error.message) || 'transition_context failed');
      }
    }
    showToast(`Context ${ctxId} → ${phase}`, 'success', 1500);
  } catch (e) {
    showToast(`Failed to move context: ${e.message}`, 'error');
  } finally {
    try { await loadContextDetails(ctxId); } catch {}
    renderApp();
  }
};
window.onCreateBranch = async (ctxId) => {
  try {
    const created = await createBranchForContext(ctxId);
    const newId = created?.ID || created?.Id || created?.id || created?.Branch?.ID || created?.branch?.id;
    const createdPhase = (created?.Phase || created?.phase || created?.Branch?.Phase || created?.branch?.phase || '').toString().toLowerCase();
    if (newId && createdPhase && createdPhase !== 'implementation') {
      await patchBranchPhaseForContext(ctxId, newId, 'implementation');
    }
    showToast(`Branch created in ${ctxId}`, 'success', 1500);
  } catch (e) {
    showToast(`Failed to create branch: ${e.message}`, 'error');
  } finally {
    renderApp();
  }
};
window.onChangeBranchPhase = async (ctxId, branchId) => {
  const sel = document.getElementById(`branch-phase-${ctxId}-${branchId}`);
  if (!sel) return;
  const phase = sel.value;
  try {
    await patchBranchPhaseForContext(ctxId, branchId, phase);
    showToast(`Branch ${branchId} → ${phase}`, 'success', 1500);
  } catch (e) {
    showToast(`Failed to change branch phase: ${e.message}`, 'error');
  } finally {
    renderApp();
  }
};

// Enhanced fetch wrapper with detailed logging and call tracking
if (!window.__mcpClientFetchWrapped) {
  const __origFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = (init?.method || 'GET').toUpperCase();
    const callId = `${method}-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;
    
    // Log request start
    enhancedLog('DEBUG', 'API', `→ ${method} ${url}`, {
      callId,
      headers: init?.headers ? Object.fromEntries(Object.entries(init.headers)) : undefined,
      hasBody: !!init?.body,
      bodyPreview: init?.body ? String(init.body).substring(0, 200) + (String(init.body).length > 200 ? '...' : '') : undefined
    });
    
    const startTime = performance.now();
    
    try {
      const res = await __origFetch(input, init);
      const duration = performance.now() - startTime;
      
      // Log response
      const logLevel = res.ok ? 'INFO' : 'WARN';
      enhancedLog(logLevel, 'API', `← ${method} ${url} [${res.status}]`, {
        callId,
        status: res.status,
        statusText: res.statusText,
        duration: `${duration.toFixed(2)}ms`,
        ok: res.ok,
        contentType: res.headers.get('content-type')
      });
      
      // Enhanced error logging for non-OK responses
      if (!res.ok) {
        let body = '';
        try { 
          body = await res.clone().text(); 
          enhancedLog('ERROR', 'API', `HTTP ${res.status} Error Body`, {
            callId,
            url,
            method,
            errorBody: body.substring(0, 500) + (body.length > 500 ? '...' : '')
          });
        } catch {}
        
        // Keep legacy log for UI compatibility
        logMessage(`[NET] ${method} ${url} -> HTTP ${res.status} ${body}`, 'error');
      } else if (/\/(sse|branch\/[^/]+\/sse)$/.test(url)) {
        enhancedLog('INFO', 'SSE', `SSE connection established: ${url}`, { callId });
        logMessage(`[NET] SSE open OK: ${url}`, 'success');
      }
      
      return res;
    } catch (e) {
      const duration = performance.now() - startTime;
      enhancedLog('ERROR', 'API', `✗ ${method} ${url} failed`, {
        callId,
        error: e.message,
        duration: `${duration.toFixed(2)}ms`,
        stack: e.stack?.split('\n').slice(0, 3).join('\n')
      });
      
      // Keep legacy log for UI compatibility
      logMessage(`[NET] ${method} ${url} fetch error: ${e.message}`, 'error');
      throw e;
    }
  };
  window.__mcpClientFetchWrapped = true;
  enhancedLog('INFO', 'API', 'Enhanced fetch wrapper installed', { timestamp: new Date().toISOString() });
}

// Minimal Phase 2 — Context helpers

function updateStatusBar() {
  const callId = trackCall('updateStatusBar', { CLIENT_PHASE, ORG_ID, CTX_ID });
  
  const text = `Phase: ${CLIENT_PHASE}${ORG_ID ? ' | Org: ' + ORG_ID : ''}${CTX_ID ? ' | Context: ' + CTX_ID : ''}`;
  const bottom = document.getElementById('phase-info');
  if (bottom) bottom.textContent = text;
  const top = document.getElementById('phase-indicator');
  if (top) top.textContent = text;
  
  enhancedLog('DEBUG', 'PHASE', 'Status bar updated', {
    callId,
    phase: CLIENT_PHASE,
    orgId: ORG_ID,
    ctxId: CTX_ID,
    text
  });
  
  return endCall(callId, true);
}

// Also reflect selection in quick-access controls
function updateContextUIIndicators() {
  updateStatusBar();
  const btn = document.getElementById('select-context-btn');
  if (btn) {
    if (CTX_ID) {
      btn.textContent = `Context: ${CTX_ID}`;
      btn.title = `Current Context ID: ${CTX_ID}`;
    } else {
      btn.textContent = 'Select Context';
      btn.title = 'Select Context';
    }
  }
  // Enable/disable Branches actions based on Context selection
  const refreshBtn = document.getElementById('refresh-branches-btn');
  if (refreshBtn) {
    refreshBtn.disabled = !CTX_ID;
  }
  const createBtn = document.getElementById('create-branch-btn');
  if (createBtn) {
    createBtn.disabled = !CTX_ID;
    createBtn.title = createBtn.disabled ? 'Select a Context to create a branch' : 'Create a new Branch (will prompt to transition context to deployment if needed)';
  }
  const detailsBtn = document.getElementById('context-details-btn');
  if (detailsBtn) {
    detailsBtn.disabled = !CTX_ID;
  }
  // Update branches list placeholder when no context is set
  const branchesList = document.getElementById('branches-list');
  if (branchesList && !CTX_ID) {
    branchesList.innerHTML = '<div class="no-tools">Select a Context to view branches</div>';
  }
}

// Phase helpers — keep UI phase mirrored with the selected Context
function normalizePhase(phase) {
  if (!phase || typeof phase !== 'string') return null;
  const p = phase.toLowerCase();
  return VALID_PHASES.includes(p) ? p : null;
}

function extractPhaseFromObject(obj) {
  try {
    const stack = [obj];
    const seen = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object') continue;
      if (seen.has(cur)) continue;
      seen.add(cur);

      // Direct keys first
      if (Object.prototype.hasOwnProperty.call(cur, 'Phase')) {
        const v = normalizePhase(cur.Phase);
        if (v) return v;
      }
      if (Object.prototype.hasOwnProperty.call(cur, 'phase')) {
        const v = normalizePhase(cur.phase);
        if (v) return v;
      }
      // Some payloads might use "Stage" but still carry the same values
      if (Object.prototype.hasOwnProperty.call(cur, 'Stage')) {
        const v = normalizePhase(cur.Stage);
        if (v) return v;
      }
      if (Object.prototype.hasOwnProperty.call(cur, 'stage')) {
        const v = normalizePhase(cur.stage);
        if (v) return v;
      }

      // Traverse nested objects/arrays
      for (const v of Object.values(cur)) {
        if (v && typeof v === 'object') stack.push(v);
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function loadContextDetails(ctxId) {
  const callId = trackCall('loadContextDetails', { ctxId });
  
  if (!ctxId) {
    enhancedLog('WARN', 'PHASE', 'loadContextDetails: no ctxId provided', { callId });
    return endCall(callId, false);
  }
  
  try {
    const data = await apiFetch(`/ctx/${ctxId}`);
    const phase = extractPhaseFromObject(data);
    if (phase) {
      const prev = CLIENT_PHASE;
      CLIENT_PHASE = phase;
      
      enhancedLog('INFO', 'PHASE', 'CLIENT_PHASE updated', {
        callId,
        ctxId,
        previousPhase: prev,
        newPhase: phase,
        source: 'loadContextDetails'
      });
      
      updateStatusBar();
      try { console.debug('[Phase] loadContextDetails', { ctxId, prev, next: phase }); } catch {}
      // If Implementation, proactively load the complete tool list so disabled tools are visible
      if (phase === 'implementation') {
        ensureCompleteToolsList();
        // Additionally, after a short delay, force a complete tools refresh
        // to ensure disabled tools appear even if initial discovery races.
        setTimeout(() => { try { callGetToolsForComplete(); } catch {} }, 600);
        // If the drawer is open, also refresh its context-scoped tool list after the same delay
        setTimeout(async () => {
          try {
            const drawer = document.getElementById('tools-drawer');
            if (drawer && drawer.classList.contains('open')) {
              await discoverToolsInDrawer(CLIENT_PHASE);
              renderToolsListsInDrawer();
            }
          } catch {}
        }, 650);
      }
      if (phase !== prev) {
        logMessage(`Context ${ctxId} phase updated: ${prev} -> ${phase}`, 'success');
        showToast(`Context phase: ${phase}`, 'success', 2000);
      } else {
        logMessage(`Context ${ctxId} phase confirmed: ${phase}`, 'info');
      }
    } else {
      logMessage(`Phase not found in context details for ${ctxId}`, 'error');
    }
  } catch (e) {
    logMessage(`Failed to load context details: ${e.message}`, 'error');
  }
}

// Expose for manual testing
window.loadContextDetails = loadContextDetails;

// Auto-select the single implementation-phase context (if any) on first load
async function autoSelectImplementationContext() {
  if (CTX_ID) return CTX_ID; // Already selected
  try {
    const data = await apiFetch('/ctx');
    let raw = Array.isArray(data) ? data : (data && (data.Data || data.items || data.contexts)) || [];
    if (!Array.isArray(raw)) raw = [];

    // First pass: see if phase is present in list response
    for (const item of raw) {
      const id = item?.ID ?? item?.Id ?? item?.id;
      if (!id) continue;
      const phase = extractPhaseFromObject(item);
      if (phase === 'implementation') {
        const prev = CTX_ID;
        CTX_ID = String(id);
        enhancedLog('INFO','PHASE','CTX_ID changed', { previous: prev, next: CTX_ID, source: 'auto-select-list' });
        updateContextUIIndicators();
        showToast(`Auto-selected implementation context: ${CTX_ID}`, 'success', 2000);
        logMessage(`Auto-selected implementation context from list: ${CTX_ID}`, 'success');
        // Sync details (ensures Phase indicator is correct)
        loadContextDetails(CTX_ID);
        // Load branches for this context
        refreshBranches();
        return CTX_ID;
      }
    }

    // Second pass: fetch details for each to determine phase
    for (const item of raw) {
      const id = item?.ID ?? item?.Id ?? item?.id;
      if (!id) continue;
      try {
        const details = await apiFetch(`/ctx/${id}`);
        const phase = extractPhaseFromObject(details);
        if (phase === 'implementation') {
          const prev = CTX_ID;
          CTX_ID = String(id);
          enhancedLog('INFO','PHASE','CTX_ID changed', { previous: prev, next: CTX_ID, source: 'auto-select-details' });
          updateContextUIIndicators();
          showToast(`Auto-selected implementation context: ${CTX_ID}`, 'success', 2000);
          logMessage(`Auto-selected implementation context from details: ${CTX_ID}`, 'success');
          loadContextDetails(CTX_ID);
          // Load branches for this context
          refreshBranches();
          return CTX_ID;
        }
      } catch (e) {
        logMessage(`Context details fetch failed for ${id}: ${e.message}`, 'error');
      }
    }

    logMessage('No implementation-phase context found to auto-select', 'info');
    return null;
  } catch (e) {
    logMessage(`Auto-select implementation context failed: ${e.message}`, 'error');
    return null;
  }
}

// Expose for manual testing
window.autoSelectImplementationContext = autoSelectImplementationContext;

async function listContexts() {
  try {
    const data = await apiFetch('/ctx');
    logMessage('List Contexts response:\n' + JSON.stringify(data, null, 2), 'info');

    // Normalize shape to [{ id, name }]
    let raw = Array.isArray(data) ? data : (data && (data.Data || data.items || data.contexts)) || [];
    if (!Array.isArray(raw)) raw = [];

    const normalized = raw.map(item => {
      if (!item || typeof item !== 'object') return null;
      const id = item.ID ?? item.Id ?? item.id ?? '';
      const name = item.Name ?? item.Title ?? item.name ?? item.title ?? '';
      return id ? { id: String(id), name: String(name || '') } : null;
    }).filter(Boolean);

    // De-duplicate by id and ignore any blanks
    const seen = new Set();
    const unique = normalized.filter(x => {
      if (seen.has(x.id)) return false;
      seen.add(x.id);
      return true;
    });

    showToast(`Found ${unique.length} contexts`, 'success');
    return unique;
  } catch (e) {
    logMessage(`List contexts failed: ${e.message}`, 'error');
    showToast('Failed to load contexts', 'error');
    return [];
  }
}

async function selectContext() {
  const contexts = await listContexts();
  if (!contexts.length) {
    showToast('No contexts available to select', 'error');
    return;
  }
  openContextSelectModal(contexts);
}

// Modal UI for selecting a Context ID
function openContextSelectModal(contexts) {
  // Remove any existing modal
  closeContextSelectModal();

  // Build overlay
  const overlay = document.createElement('div');
  overlay.id = 'context-select-overlay';
  overlay.className = 'modal-overlay';

  const card = document.createElement('div');
  card.className = 'modal-card';
  card.innerHTML = `
    <h3 style="margin: 0 0 8px 0; color: #495057;">Select Context</h3>
    <p style="margin: 0 0 12px 0; color: #6c757d; font-size: 12px;">
      Choose a context to manage branches and tools. Contexts without an ID are hidden.
    </p>
    <label for="context-select" style="display:block; font-size:12px; font-weight:600; margin:0 0 4px;">
      Context
    </label>
    <select id="context-select" style="width:100%; margin-bottom: 12px;"></select>
    <div class="modal-actions">
      <button id="context-refresh-btn" class="secondary" type="button">Refresh</button>
      <div style="flex:1"></div>
      <button id="context-cancel-btn" class="secondary" type="button">Cancel</button>
      <button id="context-apply-btn" type="button">Set Context</button>
    </div>
  `;

  overlay.appendChild(card);
  document.body.appendChild(overlay);

  const selectEl = card.querySelector('#context-select');
  renderContextSelectOptions(selectEl, contexts, CTX_ID);

  // Wire actions
  card.querySelector('#context-apply-btn').addEventListener('click', () => {
    const val = selectEl.value;
    if (val) {
      const prev = CTX_ID;
      CTX_ID = val;
      enhancedLog('INFO','PHASE','CTX_ID changed', { previous: prev, next: CTX_ID, source: 'modal' });
      updateContextUIIndicators();
      // Load context details to sync phase indicator with server
      loadContextDetails(CTX_ID);
      // Load branches for this context
      refreshBranches();
      logMessage(`Selected Context ID: ${CTX_ID}`, 'success');
      showToast(`Context set: ${CTX_ID}`, 'success');
    }
    closeContextSelectModal();
  });

  card.querySelector('#context-cancel-btn').addEventListener('click', () => {
    closeContextSelectModal();
    logMessage('Context selection canceled', 'info');
  });

  card.querySelector('#context-refresh-btn').addEventListener('click', async () => {
    const latest = await listContexts();
    renderContextSelectOptions(selectEl, latest, selectEl.value || CTX_ID);
    showToast('Context list refreshed', 'info', 1500);
  });

  // Click-outside to close
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeContextSelectModal();
  });
}

function closeContextSelectModal() {
  const existing = document.getElementById('context-select-overlay');
  if (existing) existing.remove();
}

/**
 * Show a card-window modal to confirm transitioning the Context to deployment
 * Returns a Promise<boolean> that resolves true if user confirms, false otherwise.
 */
function showTransitionToDeploymentModal(currentPhase = '') {
  // Remove any existing modal with same id
  const existing = document.getElementById('transition-deploy-overlay');
  if (existing) existing.remove();

  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.id = 'transition-deploy-overlay';
    overlay.className = 'modal-overlay';

    const card = document.createElement('div');
    card.className = 'modal-card';
    card.innerHTML = `
      <h3 style="margin: 0 0 8px 0; color: #495057;">Deploy Context Required</h3>
      <p style="margin: 0 0 12px 0; color: #6c757d; font-size: 12px;">
        Context is currently in phase <code>${currentPhase || 'unknown'}</code>. To create a branch, the context must be in <strong>deployment</strong>.
      </p>
      <div class="modal-actions">
        <button id="deploy-cancel-btn" class="secondary" type="button">Cancel</button>
        <button id="deploy-confirm-btn" type="button">Transition Now</button>
      </div>
    `;

    overlay.appendChild(card);
    document.body.appendChild(overlay);

    const cleanup = (value) => {
      const el = document.getElementById('transition-deploy-overlay');
      if (el) el.remove();
      resolve(value);
    };

    card.querySelector('#deploy-cancel-btn').addEventListener('click', () => cleanup(false));
    card.querySelector('#deploy-confirm-btn').addEventListener('click', () => cleanup(true));

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) cleanup(false);
    });

    // Optional: ESC to cancel
    const onKey = (e) => {
      if (e.key === 'Escape') {
        document.removeEventListener('keydown', onKey);
        cleanup(false);
      }
    };
    document.addEventListener('keydown', onKey);
  });
}

function renderContextSelectOptions(selectEl, contexts, selectedId) {
  if (!selectEl) return;
  selectEl.innerHTML = '';

  contexts.forEach(({ id, name }) => {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = name && name !== id ? `${id} — ${name}` : id;
    selectEl.appendChild(opt);
  });

  // Pre-select previously chosen context or first item
  if (selectedId) {
    selectEl.value = selectedId;
  }
  if (!selectEl.value && selectEl.options.length > 0) {
    selectEl.value = selectEl.options[0].value;
  }
}

// Enhanced Logging Export and Analysis Functions
function exportLogs(filterCategory = null, filterLevel = null) {
  const callId = trackCall('exportLogs', { filterCategory, filterLevel });
  
  let filteredLogs = logBuffer;
  if (filterCategory) {
    filteredLogs = filteredLogs.filter(entry => entry.category === filterCategory);
  }
  if (filterLevel) {
    filteredLogs = filteredLogs.filter(entry => entry.level === filterLevel);
  }
  
  const logText = filteredLogs.map(entry => {
    const dataSection = entry.data ? `\nData: ${entry.data}` : '';
    const stackSection = entry.stack ? `\nStack: ${entry.stack}` : '';
    return `[${entry.timestamp}] ${entry.level} ${entry.category}: ${entry.message}${dataSection}${stackSection}`;
  }).join('\n' + '='.repeat(80) + '\n');
  
  const summary = `MCP Client Debug Log Export
Generated: ${new Date().toISOString()}
Total Entries: ${filteredLogs.length}
Filter Category: ${filterCategory || 'All'}
Filter Level: ${filterLevel || 'All'}
${'='.repeat(80)}

${logText}`;
  
  const blob = new Blob([summary], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `mcp-debug-${filterCategory || 'all'}-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.txt`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  
  enhancedLog('INFO', 'ANALYSIS', `Exported ${filteredLogs.length} log entries`, {
    filterCategory,
    filterLevel,
    filename: a.download
  });
  
  return endCall(callId, true);
}

function analyzeCallPatterns() {
  const callId = trackCall('analyzeCallPatterns');
  
  const apiCalls = logBuffer.filter(entry => entry.category === 'API');
  const toolCalls = logBuffer.filter(entry => entry.category === 'TOOLS');
  const drawerCalls = logBuffer.filter(entry => entry.category === 'DRAWER');
  
  // Find duplicate API calls
  const urlCounts = {};
  const rapidCalls = [];
  let lastCallTime = 0;
  
  apiCalls.forEach(call => {
    const urlMatch = call.message.match(/[→←] \w+ (.+?)(?:\s|$)/);
    const url = urlMatch ? urlMatch[1] : 'unknown';
    urlCounts[url] = (urlCounts[url] || 0) + 1;
    
    const callTime = new Date(call.timestamp).getTime();
    if (callTime - lastCallTime < 100) { // Calls within 100ms
      rapidCalls.push({
        message: call.message,
        timestamp: call.timestamp,
        gap: callTime - lastCallTime
      });
    }
    lastCallTime = callTime;
  });
  
  const duplicateUrls = Object.entries(urlCounts)
    .filter(([url, count]) => count > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10); // Top 10 most called URLs
  
  // Analyze tool discovery patterns
  const toolDiscoveryEvents = logBuffer.filter(entry => 
    entry.message.includes('discoverTools') || 
    entry.message.includes('processToolsResponse') ||
    entry.message.includes('get_connection_based_tools')
  );
  
  // New: category counts and slow operation analyses
  const categoryCounts = logBuffer.reduce((acc, e) => { acc[e.category] = (acc[e.category] || 0) + 1; return acc; }, {});
  const slowFnMap = new Map();
  logBuffer.forEach(e => {
    if (e.category === 'CALLS' && e.message.startsWith('← ')) {
      const fnName = e.message.slice(2).trim();
      const m = (e.data || '').match(/"duration":\s*"([\d.]+)ms"/);
      if (m) {
        const d = parseFloat(m[1]);
        const s = slowFnMap.get(fnName) || { count: 0, total: 0, max: 0 };
        s.count++; s.total += d; s.max = Math.max(s.max, d);
        slowFnMap.set(fnName, s);
      }
    }
  });
  const slowFunctionsTop = Array.from(slowFnMap.entries())
    .map(([name, s]) => ({ name, avg: s.total / s.count, max: s.max, count: s.count }))
    .sort((a, b) => b.avg - a.avg)
    .slice(0, 10);

  const slowUrlMap = new Map();
  apiCalls.forEach(e => {
    if (e.message.startsWith('← ')) {
      const urlMatch = e.message.match(/[←] \w+ (.+?) \[/);
      const url = urlMatch ? urlMatch[1] : 'unknown';
      const m = (e.data || '').match(/"duration":\s*"([\d.]+)ms"/);
      if (m) {
        const d = parseFloat(m[1]);
        const s = slowUrlMap.get(url) || { count: 0, total: 0, max: 0 };
        s.count++; s.total += d; s.max = Math.max(s.max, d);
        slowUrlMap.set(url, s);
      }
    }
  });
  const slowEndpointsTop = Array.from(slowUrlMap.entries())
    .map(([url, s]) => ({ url, avg: s.total / s.count, max: s.max, count: s.count }))
    .sort((a, b) => b.avg - a.avg)
    .slice(0, 10);

  const analysis = {
    summary: {
      totalLogEntries: logBuffer.length,
      apiCalls: apiCalls.length,
      toolCalls: toolCalls.length,
      drawerCalls: drawerCalls.length,
      duplicateUrls: duplicateUrls.length,
      rapidCalls: rapidCalls.length,
      toolDiscoveryEvents: toolDiscoveryEvents.length
    },
    duplicateUrls,
    rapidCalls: rapidCalls.slice(0, 10),
    toolDiscoveryPattern: toolDiscoveryEvents.map(e => ({
      timestamp: e.timestamp,
      message: e.message,
      level: e.level
    })),
    categoryCounts,
    slowFunctionsTop,
    slowEndpointsTop
  };
  
  enhancedLog('INFO', 'ANALYSIS', 'Call pattern analysis completed', analysis);
  
  // Also show in console for immediate review
  console.group('🔍 MCP Client Call Pattern Analysis');
  console.log('Summary:', analysis.summary);
  console.log('Most Duplicate URLs:', analysis.duplicateUrls);
  console.log('Rapid Fire Calls:', analysis.rapidCalls);
  console.log('Tool Discovery Pattern:', analysis.toolDiscoveryPattern);
  console.log('Slow Functions (avg ms):', analysis.slowFunctionsTop);
  console.log('Slow Endpoints (avg ms):', analysis.slowEndpointsTop);
  console.groupEnd();
  
  return endCall(callId, analysis);
}

function clearLogBuffer() {
  const previousCount = logBuffer.length;
  logBuffer.length = 0;
  callTracker.clear();
  
  enhancedLog('INFO', 'ANALYSIS', `Log buffer cleared (${previousCount} entries removed)`);
  showToast(`Cleared ${previousCount} log entries`, 'info', 2000);
}

function setLogLevel(level) {
  const oldLevel = Object.keys(LOG_LEVELS).find(key => LOG_LEVELS[key] === currentLogLevel);
  currentLogLevel = LOG_LEVELS[level] || LOG_LEVELS.DEBUG;
  
  enhancedLog('INFO', 'ANALYSIS', `Log level changed from ${oldLevel} to ${level}`);
  showToast(`Log level: ${level}`, 'info', 1500);
}

// Expose helpers
window.updateStatusBar = updateStatusBar;
window.listContexts = listContexts;
window.selectContext = selectContext;

// Expose enhanced logging functions
window.enhancedLog = enhancedLog;
window.trackCall = trackCall;
window.endCall = endCall;
window.exportLogs = exportLogs;
window.analyzeCallPatterns = analyzeCallPatterns;
window.clearLogBuffer = clearLogBuffer;
window.setLogLevel = setLogLevel;

// Branches data structures and functions
let branchesById = new Map();
let currentBranches = [];

function shortId(id) {
  const s = String(id || '');
  if (s.length <= 12) return s;
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return isNaN(d) ? String(ts) : d.toLocaleString();
}

async function refreshBranches() {
  if (!CTX_ID) {
    showToast('Select a Context to view branches', 'info', 2000);
    logMessage('refreshBranches: CTX_ID is not set', 'error');
    return;
  }
  const listEl = document.getElementById('branches-list');
  if (listEl) {
    listEl.innerHTML = '<div class="loading">Loading branches…</div>';
  }
  try {
    const data = await apiFetch(`/ctx/${CTX_ID}/branch`);
    let raw = Array.isArray(data) ? data : (data && (data.Data || data.items || data.branches)) || [];
    if (!Array.isArray(raw)) raw = [];

    const branches = raw.map(b => {
      const id = b?.ID ?? b?.Id ?? b?.id;
      if (!id) return null;
      const phase = normalizePhase(b?.Phase ?? b?.phase ?? b?.Stage ?? b?.stage) || 'unknown';
      return { ...b, _id: String(id), _phase: phase };
    }).filter(Boolean);

    currentBranches = branches;
    branchesById = new Map(branches.map(b => [b._id, b]));

    renderBranchesList(branches);
    logMessage(`Loaded ${branches.length} branches for context ${CTX_ID}`, 'success');
    showToast(`Branches: ${branches.length}`, 'success', 1500);
  } catch (e) {
    if (listEl) {
      listEl.innerHTML = '<div class="no-tools">Failed to load branches</div>';
    }
    logMessage(`Failed to load branches: ${e.message}`, 'error');
    showToast('Failed to load branches', 'error');
  }
}

function renderBranchesList(branches) {
  const listEl = document.getElementById('branches-list');
  if (!listEl) {
    logMessage('branches-list element not found', 'error');
    return;
  }
  if (!branches || branches.length === 0) {
    listEl.innerHTML = '<div class="no-tools">No branches found for this context</div>';
    return;
  }
  let html = '';
  branches.forEach(b => {
    const created = fmtTime(b.CreatedAt ?? b.createdAt ?? b.Created ?? b.created);
    const updated = fmtTime(b.UpdatedAt ?? b.updatedAt ?? b.Updated ?? b.updated);
    const metaBits = [];
    if (created) metaBits.push(`Created: ${created}`);
    if (updated) metaBits.push(`Updated: ${updated}`);
    const meta = metaBits.join(' | ');

    html += `
      <div class="branch-item" onclick="showBranchDetailsById('${b._id}')">
        <div class="branch-header">
          <span class="branch-id">${shortId(b._id)}</span>
          <span class="phase-pill phase-${b._phase}">${b._phase}</span>
        </div>
        ${meta ? `<div class="branch-meta">${meta}</div>` : ''}
      </div>
    `;
  });
  listEl.innerHTML = html;
}

function showBranchDetailsById(branchId) {
  const branch = branchesById.get(branchId);
  if (!branch) {
    logMessage(`Branch not found: ${branchId}`, 'error');
    return;
  }
  const inspector = document.getElementById('tool-inspector');
  if (!inspector) return;

  const phase = branch._phase || normalizePhase(branch.Phase || branch.phase) || 'unknown';
  const created = fmtTime(branch.CreatedAt ?? branch.createdAt ?? branch.Created ?? branch.created);
  const updated = fmtTime(branch.UpdatedAt ?? branch.updatedAt ?? branch.Updated ?? branch.updated);

  const phaseOptions = VALID_PHASES.map(p => `<option value="${p}" ${p === phase ? 'selected' : ''}>${p}</option>`).join('');
  inspector.innerHTML = `
    <div class="tool-info">
      <div class="tool-info-header">
        <h4>Branch ${shortId(branchId)}</h4>
        <span class="phase-pill phase-${phase}" title="Phase">${phase}</span>
      </div>
      <div class="tool-status">
        <div><strong>ID:</strong> <code>${branchId}</code></div>
        ${created ? `<div><strong>Created:</strong> ${created}</div>` : ''}
        ${updated ? `<div><strong>Updated:</strong> ${updated}</div>` : ''}
      </div>
      <div class="form-field" style="margin-top:12px;">
        <label for="branch-phase-select-${branchId}">Phase</label>
        <select id="branch-phase-select-${branchId}" name="Phase">${phaseOptions}</select>
        <div class="form-actions" style="margin-top:8px;">
          <button type="button" onclick="updateBranchPhaseUI('${branchId}')">Save Phase</button>
        </div>
        <small style="color:#6c757d;display:block;margin-top:4px;">Changing a branch phase uses REST PATCH. No changes are made until you click Save.</small>
      </div>
    </div>
    <div class="schema-viewer">
      <h5>Branch JSON</h5>
      <div class="json-viewer">${createCollapsibleJSON(branch)}</div>
    </div>
  `;
}

// Update branch phase (PATCH) and refresh list/inspector
async function updateBranchPhaseUI(branchId) {
  if (!CTX_ID) {
    showToast('Select a Context first', 'error');
    return;
  }
  const branch = branchesById.get(branchId);
  if (!branch) {
    showToast('Branch not found', 'error');
    return;
  }
  const selectEl = document.getElementById(`branch-phase-select-${branchId}`);
  if (!selectEl) {
    showToast('Phase selector not found', 'error');
    return;
  }
  const newPhase = (selectEl.value || '').toLowerCase();
  const currentPhase = (branch._phase || '').toLowerCase();
  if (!VALID_PHASES.includes(newPhase)) {
    showToast('Invalid phase', 'error');
    return;
  }
  if (newPhase === currentPhase) {
    showToast('Phase unchanged', 'info', 1500);
    return;
  }

  // Disable button while updating
  const btn = selectEl.parentElement.querySelector('button[type="button"]');
  if (btn) btn.disabled = true;

  try {
    await apiFetch(`/ctx/${CTX_ID}/branch/${branchId}`, {
      method: 'PATCH',
      body: JSON.stringify({ Phase: newPhase })
    });
    logMessage(`Branch ${branchId} phase updated: ${currentPhase} -> ${newPhase}`, 'success');
    showToast(`Branch phase: ${newPhase}`, 'success', 2000);
    // Reload branches and re-open inspector view for this branch
    await refreshBranches();
    showBranchDetailsById(branchId);
  } catch (e) {
    logMessage(`Failed to update branch phase: ${e.message}`, 'error');
    showToast('Failed to update phase', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Branch creation and context details helpers
async function createBranch() {
  if (!CTX_ID) {
    showToast('Select a Context first', 'error');
    return;
  }
  const btn = document.getElementById('create-branch-btn');
  if (btn) btn.disabled = true;
  try {
    // Server requires context to be in deployment to branch
    if (CLIENT_PHASE !== 'deployment') {
      const proceed = await showTransitionToDeploymentModal(CLIENT_PHASE);
      if (!proceed) {
        showToast('Branch creation canceled (context not deployed)', 'info', 2500);
        if (btn) btn.disabled = false;
        return;
      }
      try {
        await apiFetch(`/ctx/${CTX_ID}`, {
          method: 'PATCH',
          body: JSON.stringify({ Phase: 'deployment' })
        });
        logMessage('REST: Context transitioned to deployment', 'info');
      } catch (e) {
        logMessage(`REST context PATCH to deployment failed: ${e.message}`, 'error');
      }
      // Re-sync context phase and UI indicators
      await loadContextDetails(CTX_ID);
      updateContextUIIndicators();
      if (CLIENT_PHASE !== 'deployment') {
        throw new Error('Context did not reach deployment phase. Cannot create branch yet.');
      }
      showToast('Context transitioned to deployment', 'success', 2000);
    }

    const result = await apiFetch(`/ctx/${CTX_ID}/branch`, {
      method: 'POST',
      body: JSON.stringify({})
    });
    logMessage(`Created branch in context ${CTX_ID}:\n${JSON.stringify(result, null, 2)}`, 'success');
    showToast('Branch created', 'success', 2000);
    await refreshBranches();

    // Try to open the newly created branch if we can infer its ID
    let newId = null;
    if (result && typeof result === 'object') {
      newId = result.ID || result.Id || result.id || result.Branch?.ID || result.branch?.id || null;
    }
    if (!newId && Array.isArray(currentBranches) && currentBranches.length) {
      // Heuristic: pick the most recently updated
      const sorted = [...currentBranches].sort((a, b) => {
        const au = new Date(a.UpdatedAt || a.updatedAt || a.CreatedAt || a.createdAt || 0);
        const bu = new Date(b.UpdatedAt || b.updatedAt || b.CreatedAt || b.createdAt || 0);
        return bu - au;
      });
      newId = sorted[0]?._id;
    }
    if (newId) {
      showBranchDetailsById(String(newId));
    }
  } catch (e) {
    logMessage(`Failed to create branch: ${e.message}`, 'error');
    showToast('Failed to create branch', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadAndShowContextDetails() {
  if (!CTX_ID) {
    showToast('Select a Context first', 'error');
    return;
  }
  try {
    const data = await apiFetch(`/ctx/${CTX_ID}`);
    const inspector = document.getElementById('tool-inspector');
    if (!inspector) return;

    const phase = extractPhaseFromObject(data) || CLIENT_PHASE || 'unknown';
    const ssePath =
      (data && (data.Transports?.SSE || data.transports?.sse)) || '';
    const staticToken = data && (data.StaticToken || data.staticToken);
    const fullSseUrl = ssePath ? `${MCP_BASE()}${ssePath}` : '';

    inspector.innerHTML = `
      <div class="tool-info">
        <div class="tool-info-header">
          <h4>Context Details</h4>
          <span class="phase-pill phase-${phase}" title="Phase">${phase}</span>
        </div>
        <div class="tool-status">
          <div><strong>ID:</strong> <code>${CTX_ID}</code></div>
          ${ssePath ? `<div><strong>Transports.SSE:</strong> <code>${ssePath}</code></div>` : ''}
          ${fullSseUrl ? `<div><strong>Full SSE URL:</strong> <code>${fullSseUrl}</code> <button type="button" style="width:auto" onclick="showManualCopyInstructions('${fullSseUrl}','Context SSE URL','Copy this URL to use in a client that supports SSE.')">Copy URL</button></div>` : ''}
          ${staticToken ? `<div><strong>StaticToken:</strong> <code>••••••••••••••••</code> <button type="button" style="width:auto" onclick="showManualCopyInstructions('${staticToken}','Static Token','Use this token with Authorization: Static when connecting to the branch-scoped SSE shown above. It will not work with the global /sse session.')">Copy Token</button></div>` : ''}
        </div>
      </div>
      <div class="schema-viewer">
        <h5>Auth Guidance</h5>
        <div class="schema-preview">
          <ul style="margin:0 0 8px 16px; padding:0; color:#495057; font-size:12px;">
            <li>Global session: GET ${MCP_SERVER} with Authorization: Bearer ...; POST /messages with the same Bearer token.</li>
            ${ssePath ? `<li>Branch session: GET ${ssePath} with Authorization: Static &lt;token&gt;; POST /messages with the same Static token.</li>` : `<li>If no branch SSE is listed, promote a branch (e.g., to evaluation) to obtain Transports.SSE and StaticToken.</li>`}
            <li>Do not mix auth schemes: the /messages request must use the same auth type as the SSE that produced the sessionId.</li>
          </ul>
        </div>
        <h5>Raw Context JSON</h5>
        <div class="json-viewer">${createCollapsibleJSON(data)}</div>
      </div>
    `;
    logMessage(`Loaded context details for ${CTX_ID}`, 'success');
  } catch (e) {
    logMessage(`Failed to load context details: ${e.message}`, 'error');
    showToast('Failed to load context details', 'error');
  }
}

// Expose new functions
window.refreshBranches = refreshBranches;
window.showBranchDetailsById = showBranchDetailsById;
window.updateBranchPhaseUI = updateBranchPhaseUI;
window.createBranch = createBranch;
window.loadAndShowContextDetails = loadAndShowContextDetails;

// Store discovered tools globally
let discoveredTools = [];
let fmToolsData = []; // Store FileMaker tools data
let currentSessionId = null;

// Debugging instrumentation: timestamps for dataset provenance
window.__toolsListTs = window.__toolsListTs || 0;     // last time a tools/list payload was applied
window.__completeToolsTs = window.__completeToolsTs || 0; // last time a complete (get_connection_based_tools) merge was applied
window.__completeInFlight = window.__completeInFlight || false; // true while get_connection_based_tools request is in-flight
// Drawer-scoped session and tools (context-specific)
let drawerSession = null; // { ctxId, id, reader, authHeader, pending: Map, sseUrl }
let drawerTools = [];
let drawerCompleteToolsLoaded = false;
let pendingToolRequests = new Map(); // Track pending tool execution requests
let keepAliveInterval = null;
let reconnectAttempts = 0;
let maxReconnectAttempts = 5;

/**
 * Developer tool names are sourced from the phase policy module to avoid drift.
 * Keep this alias for existing references while migrating usage to policy helpers.
 */
const DEVELOPER_TOOL_NAMES = POLICY_DEV_TOOLS.slice();

// Track pending script calls for timeout handling
let pendingScriptCalls = new Map();
const SCRIPT_CALL_TIMEOUT = 30000; // 30 seconds


// Called by FileMaker on page load
window.initializeClient = function(configJson) {
  try {
    const config = JSON.parse(configJson);
    MCP_SERVER = config.MCP_SERVER;
    AUTH_TOKEN = config.AUTH_TOKEN || "";
    AUTH_TYPE = config.AUTH_TYPE || 'Bearer';
    CLIENT_PHASE = (config.PHASE || config.Mode || config.MODE || 'evaluation');
    // Optional org/context for REST endpoints
    ORG_ID = config.ORG_ID || null;
    CTX_ID = config.CTX_ID || null;
    
    // Store FileMaker connection details for use in tools
    window.FM_CONFIG = {
      SERVER: config.SERVER,
      USERNAME: config.USERNAME,
      PASSWORD: config.PASSWORD,
      DATABASE: config.DATABASE
    };
    
    isInitialized = true;
    
    // Initialize UI and connect
    initializeUI();
    // If a Context is already provided, fetch its details to sync Phase; otherwise auto-select the implementation-phase context
    if (CTX_ID) {
      loadContextDetails(CTX_ID);
    } else {
      autoSelectImplementationContext();
    }
    connectSSE();
    
    // Refresh tools immediately after initialization
    setTimeout(() => {
      discoverTools();
    }, 1000); // Wait 1 second for SSE connection to establish
  } catch (e) {
    console.error("Invalid config:", e.message);
    // fmCallScript("HandleMCP_Error", "Invalid config: " + e.message);
  }
};

// Initialize UI based on current state
function initializeUI() {
  if (isInitialized) {
    const contentArea = document.getElementById('content-area');
    if (!contentArea) {
      debugLog('ERROR: content-area element not found');
      return;
    }
    // Legacy management panel removed: always render Overview
    // ensureModeSwitcher();
    renderApp();
    updateContextUIIndicators();
    return;
    contentArea.innerHTML = `
      <div class="management-panel" id="management-panel">
        <div class="tools-section">
          <div class="section-header">
            <h3>Available Tools</h3>
            <div class="header-controls">
              <button onclick="selectContext()" id="select-context-btn">Select Context</button>
              <button onclick="getFMTools()" id="get-fm-tools-btn">Get FM Tools</button>
              <button onclick="discoverTools()">Refresh Tools</button>
            </div>
          </div>
          <div class="branches-section">
            <div class="section-header">
              <h3>Branches</h3>
              <div class="header-controls">
                <button onclick="loadAndShowContextDetails()" id="context-details-btn" ${CTX_ID ? '' : 'disabled'}>Context Details</button>
                <button onclick="createBranch()" id="create-branch-btn" ${CTX_ID ? '' : 'disabled'}>Create Branch</button>
                <button onclick="refreshBranches()" id="refresh-branches-btn" ${CTX_ID ? '' : 'disabled'}>Refresh Branches</button>
              </div>
            </div>
            <div id="branches-list" class="branches-list">
              ${CTX_ID ? '<div class="loading">Click "Refresh Branches" to load branches</div>' : '<div class="no-tools">Select a Context to view branches</div>'}
            </div>
          </div>

          <div style="margin-bottom: 12px;">
            <div class="search-container">
              <input type="text" id="available-tools-search" placeholder="Search tools..." 
                     onkeyup="filterAvailableTools()" 
                     class="search-input" 
                     autocorrect="off" spellcheck="false">
              <button class="search-clear hidden" id="available-tools-clear" onclick="clearAvailableToolsSearch()" title="Clear search">×</button>
            </div>
          </div>
          <div id="tools-list" class="tools-list">
            <div class="loading">Click "Refresh Tools" to load available tools</div>
          </div>
        </div>
        
        <div class="gutter gutter-left" data-direction="left"></div>
        
        <div class="inspector-section">
          <div class="section-header">
            <h3>Tool Inspector</h3>
            <div class="header-controls">
              <button class="hamburger-menu" onclick="toggleActivityLog()" title="Toggle Activity Log">
                <span class="hamburger-line"></span>
                <span class="hamburger-line"></span>
                <span class="hamburger-line"></span>
              </button>
            </div>
          </div>
          <div id="tool-inspector">
            <div class="no-selection">Select a tool from the list to inspect and execute it</div>
          </div>
        </div>
        
        <div class="gutter gutter-right" data-direction="right"></div>
        
        <div class="log-section">
          <div class="section-header">
            <h3>Activity Log</h3>
            <div class="header-controls">
              <button onclick="clearLog()">Clear</button>
            </div>
          </div>
          <div id="messages" class="log-container"></div>
        </div>
      </div>
      
      <div class="status-bar">
        <span>Server: ${MCP_SERVER}</span>
        <span id="phase-info">Phase: ${CLIENT_PHASE}${ORG_ID ? ' | Org: ' + ORG_ID : ''}${CTX_ID ? ' | Context: ' + CTX_ID : ''}</span>
        <span id="connection-status">Connecting...</span>
      </div>
    `;
    
    // Update indicators (top status bar and button) now that DOM exists
    updateContextUIIndicators();
    
    // Initialize draggable gutters after DOM is created
    setTimeout(() => {
      initializeDraggableGutters();
    }, 0);
  } else {
    const contentArea = document.getElementById('content-area');
    if (!contentArea) {
      return;
    }
    contentArea.innerHTML = `
      <div class="waiting-panel">
        <div class="waiting-message">
          <h3>MCP Client</h3>
          <p>Waiting for FileMaker initialization...</p>
          <div class="status-indicator">
            <div class="status-dot"></div>
            <span>Ready to connect</span>
          </div>
          <div style="margin-top: 20px; font-size: 12px; color: #666;">
            Debug: isInitialized = ${isInitialized}
          </div>
        </div>
      </div>
    `;
  }
}

// SSE connection with fetch streaming to support Authorization headers
/**
 * Establish the global SSE connection using Bearer auth.
 * - Parses sessionId from SSE stream
 * - Routes JSON-RPC tool list and tool responses
 * - Keeps the connection alive with periodic pings and retries on failure
 */
function connectSSE() {
  if (!isInitialized || !MCP_SERVER || !AUTH_TOKEN) {
    return;
  }
  
  fetch(MCP_SERVER, {
    method: 'GET',
    headers: {
      'Accept': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Authorization': getAuthHeader()
    }
  })
  .then(response => {
    if (!response.ok) {
      return response.text().then(errorText => {
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      });
    }
    const statusEl = document.getElementById('connection-status');
    if (statusEl) statusEl.textContent = "Connected";
    
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    
    function readStream() {
      reader.read().then(({ done, value }) => {
        if (done) {
          const statusEl = document.getElementById('connection-status');
          if (statusEl) statusEl.textContent = "Disconnected";
          
          // Stop keep-alive and attempt reconnection
          if (keepAliveInterval) {
            clearInterval(keepAliveInterval);
            keepAliveInterval = null;
          }
          attemptReconnect();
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
              logMessage(data, "info");
              
              // Check if this is a session ID message or JSON-RPC response
              if (data.includes('/messages?sessionId=')) {
                // Extract and store session ID
                const sessionMatch = data.match(/\/messages\?sessionId=([^"\s]+)/);
                if (sessionMatch) {
                  currentSessionId = sessionMatch[1].trim();
                }
              } else {
                // Check if this is a JSON-RPC response
                try {
                  const jsonData = JSON.parse(data);
                  if (jsonData.result && jsonData.result.tools && jsonData.method !== 'tools/list') {
                    // This is a tools/list response, process it
                    try { console.debug('[SSE] Received tools payload', { hasMethod: !!jsonData.method, method: jsonData.method, tools: (jsonData.result.tools || []).length, phase: CLIENT_PHASE, completeLoaded: !!window.__completeToolsLoaded }); } catch {}
                    processToolsResponse(jsonData);
                  } else if (jsonData.result && jsonData.id && !jsonData.result.tools) {
                    // This is a tool execution response, process it
                    try { console.debug('[SSE] Received tool execution payload', { id: jsonData.id, hasError: !!jsonData.error }); } catch {}
                    processToolExecutionResponse(jsonData);
                  }
                } catch (e) {
                  // Not JSON, just log it normally
                }
              }
            }
          }
        }
        
        // Continue reading
        readStream();
      }).catch(error => {
        const statusEl = document.getElementById('connection-status');
        if (statusEl) statusEl.textContent = "Read Error";
        
        // Stop keep-alive and attempt reconnection
        if (keepAliveInterval) {
          clearInterval(keepAliveInterval);
          keepAliveInterval = null;
        }
        attemptReconnect();
      });
    }
    
    // Start reading the stream
    readStream();
    
    // Store for cleanup
    eventSource = { reader, close: () => reader.cancel() };
    
    // Start keep-alive mechanism
    startKeepAlive();
    
    // Reset reconnect attempts on successful connection
    reconnectAttempts = 0;
    
  })
  .catch(error => {
    const statusEl = document.getElementById('connection-status');
    if (statusEl) statusEl.textContent = "Connection Failed";
    
    // Attempt to reconnect with exponential backoff
    attemptReconnect();
  });
}

// FileMaker callback utility (supports both jsinFM and webkit)
function fmCallScript(scriptName, param, timeoutMs = SCRIPT_CALL_TIMEOUT) {
  const callId = `${scriptName}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  
  // Set up timeout tracking
  const timeoutId = setTimeout(() => {
    if (pendingScriptCalls.has(callId)) {
      pendingScriptCalls.delete(callId);
      logMessage(`Script call timeout: ${scriptName} (${timeoutMs}ms)`, "error");
    }
  }, timeoutMs);
  
  pendingScriptCalls.set(callId, {
    scriptName,
    param,
    timeoutId,
    startTime: Date.now()
  });
  
  if (window.FileMaker && typeof window.FileMaker.PerformScript === "function") {
    FileMaker.PerformScript(scriptName, param);
  } else if (window.FileMaker && typeof window.FileMaker.PerformScriptWithOption === "function") {
    FileMaker.PerformScriptWithOption(scriptName, param, 0);
  } else if (
    window.webkit &&
    window.webkit.messageHandlers &&
    window.webkit.messageHandlers[scriptName]
  ) {
    window.webkit.messageHandlers[scriptName].postMessage(param);
  }
  
  return callId;
}

// Function to mark script call as completed (call from FileMaker when script finishes)
window.markScriptCallComplete = function(scriptName) {
  // Find and clear any pending calls for this script
  for (const [callId, callInfo] of pendingScriptCalls.entries()) {
    if (callInfo.scriptName === scriptName) {
      clearTimeout(callInfo.timeoutId);
      pendingScriptCalls.delete(callId);
      const duration = Date.now() - callInfo.startTime;
      logMessage(`Script completed: ${scriptName} (${duration}ms)`, "info");
      break;
    }
  }
};


// Create collapsible JSON with copy functionality
function createCollapsibleJSON(data, level = 0, originalData = null) {
  // Store original data at root level
  if (originalData === null) originalData = data;
  
  const id = `json-${Math.random().toString(36).substr(2, 9)}`;
  
  // Add copy button at root level
  let copyButton = '';
  if (level === 0) {
    copyButton = `<button class="json-copy-btn" onclick="copyJSON('${id}-original')" style="float: right; margin-bottom: 8px; padding: 4px 8px; font-size: 11px; background-color: #6c757d; color: white; border: 1px solid #6c757d; border-radius: 3px; cursor: pointer;">Copy JSON</button>
    <textarea id="${id}-original" style="display: none;">${JSON.stringify(originalData, null, 2)}</textarea>
    <div style="clear: both;"></div>`;
  }
  
  if (typeof data !== 'object' || data === null) {
    return copyButton + `<span class="json-primitive" style="color: #008000;">${JSON.stringify(data)}</span>`;
  }
  
  if (Array.isArray(data)) {
    if (data.length === 0) return copyButton + '<span class="json-primitive" style="color: #008000;">[]</span>';
    
    let html = copyButton + `<span class="json-toggle" onclick="toggleJSON('${id}')" id="${id}-toggle" style="cursor: pointer; user-select: none; color: #666; font-family: monospace;">▼</span> [`;
    html += `<div class="json-collapsible" id="${id}" style="font-family: monospace; font-size: 12px;">`;
    
    data.forEach((item, index) => {
      html += `<div style="margin-left: 20px;">`;
      html += createCollapsibleJSON(item, level + 1, originalData);
      if (index < data.length - 1) html += ',';
      html += '</div>';
    });
    
    html += '</div>]';
    return html;
  }
  
  // Object
  const keys = Object.keys(data);
  if (keys.length === 0) return copyButton + '<span class="json-primitive" style="color: #008000;">{}</span>';
  
  let html = copyButton + `<span class="json-toggle" onclick="toggleJSON('${id}')" id="${id}-toggle" style="cursor: pointer; user-select: none; color: #666; font-family: monospace;">▼</span> {`;
  html += `<div class="json-collapsible" id="${id}" style="font-family: monospace; font-size: 12px;">`;
  
  keys.forEach((key, index) => {
    html += `<div style="margin-left: 20px;">`;
    html += `<span class="json-key" style="color: #0066cc; font-weight: bold;">"${key}"</span>: `;
    html += createCollapsibleJSON(data[key], level + 1, originalData);
    if (index < keys.length - 1) html += ',';
    html += '</div>';
  });
  
  html += '</div>}';
  return html;
}

function toggleJSON(id) {
  const content = document.getElementById(id);
  const toggle = document.getElementById(id + '-toggle');
  
  if (content.style.display === 'none') {
    content.style.display = 'block';
    toggle.textContent = '▼';
  } else {
    content.style.display = 'none';
    toggle.textContent = '▶';
  }
}

function copyJSON(textareaId) {
  const textarea = document.getElementById(textareaId);
  const jsonText = textarea.value;
  
  // Try modern Clipboard API first
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(jsonText).then(() => {
      showCopySuccess(event.target);
      logMessage('JSON copied to clipboard using Clipboard API', 'info');
    }).catch(err => {
      logMessage(`Clipboard API failed: ${err.message}`, 'error');
      fallbackCopyJSON(textarea);
    });
  } else {
    // Fallback to older method
    fallbackCopyJSON(textarea);
  }
}

function fallbackCopyJSON(textarea) {
  try {
    // Make sure textarea is visible and selectable
    textarea.style.position = 'absolute';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    textarea.style.display = 'block';
    textarea.style.opacity = '0';
    
    // Focus and select
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    
    // Try to copy
    const successful = document.execCommand('copy');
    
    if (successful) {
      showCopySuccess(event.target);
      logMessage('JSON copied to clipboard using fallback method', 'info');
    } else {
      throw new Error('execCommand returned false');
    }
  } catch (err) {
    logMessage(`Failed to copy JSON: ${err.message}`, "error");
    // Show manual copy instructions
    showManualCopyInstructions(textarea.value);
  } finally {
    // Reset textarea styles
    textarea.style.position = '';
    textarea.style.left = '';
    textarea.style.top = '';
    textarea.style.display = 'none';
    textarea.style.opacity = '';
  }
}

function showCopySuccess(btn) {
  const originalText = btn.textContent;
  const originalBg = btn.style.backgroundColor;
  btn.textContent = 'Copied!';
  btn.style.backgroundColor = '#88A9C3';
  setTimeout(() => {
    btn.textContent = originalText;
    btn.style.backgroundColor = originalBg;
  }, 1500);
}

function showManualCopyInstructions(text, title = 'Copy Content', message = 'Use the Copy button or select and copy the text below.') {
  // Remove any existing copy modal
  const existing = document.getElementById('copy-modal-overlay');
  if (existing) existing.remove();

  // Create a modal-like overlay for copy-friendly UX
  const overlay = document.createElement('div');
  overlay.id = 'copy-modal-overlay';
  overlay.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background-color: rgba(0, 0, 0, 0.5);
    z-index: 10000;
    display: flex;
    align-items: center;
    justify-content: center;
  `;
  
  const modal = document.createElement('div');
  modal.style.cssText = `
    background: white;
    padding: 20px;
    border-radius: 8px;
    width: min(700px, 90vw);
    max-height: 80vh;
    overflow: auto;
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.3);
  `;
  modal.setAttribute('data-copy-modal', '1');
  
  modal.innerHTML = `
    <h3 style="margin: 0 0 12px 0; color: #495057;">${title}</h3>
    <p style="margin: 0 0 12px 0; color: #6c757d; font-size: 13px;">${message}</p>
    <textarea id="copy-modal-textarea" readonly style="width: 100%; height: 220px; box-sizing: border-box; font-family: monospace; font-size: 12px; margin: 8px 0 12px 0; padding: 8px; background: #f8f9fa; border: 1px solid #e9ecef; border-radius: 4px;"></textarea>
    <div style="display: flex; gap: 8px; justify-content: flex-end;">
      <button onclick="copyFromOpenCopyModal()" style="padding: 8px 16px; background: #495057; color: white; border: none; border-radius: 4px; cursor: pointer;">Copy</button>
      <button onclick="document.getElementById('copy-modal-overlay').remove()" style="padding: 8px 16px; background: #6c757d; color: white; border: none; border-radius: 4px; cursor: pointer;">Cancel</button>
    </div>
  `;
  
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  // Fill and pre-select content for convenience
  const textareaInModal = modal.querySelector('#copy-modal-textarea');
  if (textareaInModal) {
    textareaInModal.value = text || '';
    textareaInModal.focus();
    textareaInModal.select();
  }
}

// Copy handler for the modal (uses a click event = trusted user activation)
function copyFromOpenCopyModal() {
  const textarea = document.querySelector('#copy-modal-textarea');
  if (!textarea) return;
  const content = textarea.value || '';

  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(content).then(() => {
      const overlay = document.getElementById('copy-modal-overlay');
      if (overlay) overlay.remove();
      showToast('Copied to clipboard', 'success', 1500);
    }).catch(() => {
      // Fallback: use a temporary textarea
      const temp = document.createElement('textarea');
      temp.value = content;
      temp.style.position = 'fixed';
      temp.style.left = '0';
      temp.style.top = '0';
      temp.style.opacity = '0';
      document.body.appendChild(temp);
      temp.focus();
      temp.select();
      temp.setSelectionRange(0, temp.value.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(temp);
      if (ok) {
        const overlay = document.getElementById('copy-modal-overlay');
        if (overlay) overlay.remove();
        showToast('Copied to clipboard', 'success', 1500);
      } else {
        // As a last resort, keep the text selected for manual copy
        showToast('Select and copy the text manually', 'info', 2000);
      }
    });
  } else {
    // Fallback path for environments without navigator.clipboard
    const temp = document.createElement('textarea');
    temp.value = content;
    temp.style.position = 'fixed';
    temp.style.left = '0';
    temp.style.top = '0';
    temp.style.opacity = '0';
    document.body.appendChild(temp);
    temp.focus();
    temp.select();
    temp.setSelectionRange(0, temp.value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(temp);
    if (ok) {
      const overlay = document.getElementById('copy-modal-overlay');
      if (overlay) overlay.remove();
      showToast('Copied to clipboard', 'success', 1500);
    } else {
      showToast('Select and copy the text manually', 'info', 2000);
    }
  }
}

// Initialize waiting state on page load
document.addEventListener('DOMContentLoaded', () => {
  initializeUI();
  if (!window.__drawerClickDelegateInstalled) {
    document.addEventListener('click', (e) => {
      const trigger = e.target.closest('[data-open-drawer]');
      if (trigger) {
        const id = trigger.getAttribute('data-open-drawer');
        if (id) {
          const branchPhase = trigger.getAttribute('data-branch-phase') || '';
          const branchId = trigger.getAttribute('data-branch-id') || '';
          try { openToolsDrawer(id, { branchPhase, branchId }); } catch { try { window.openToolsDrawer && window.openToolsDrawer(id, { branchPhase, branchId }); } catch {} }
          e.preventDefault();
        }
      }
    });
    // Delegate right-click on connection tool pills in the drawer to toggle enable/disable
    document.addEventListener('contextmenu', (e) => {
      const pill = e.target.closest('.drawer-tools-list .tool-pill');
      if (pill && pill.closest('#drawer-conn-tools')) {
        const name = pill.getAttribute('data-name');
        if (name) {
          try { e.preventDefault(); e.stopPropagation(); } catch {}
          try { toggleDrawerToolEnabled(e, name); } catch { try { window.toggleDrawerToolEnabled && window.toggleDrawerToolEnabled(e, name); } catch {} }
        }
      }
    });
    window.__drawerClickDelegateInstalled = true;
  }
});

// Also add a window.onload handler
window.addEventListener('load', () => {
  // Window loaded
});

function disconnect() {
  // Stop keep-alive
  if (keepAliveInterval) {
    clearInterval(keepAliveInterval);
    keepAliveInterval = null;
  }
  
  if (eventSource && eventSource.close) {
    eventSource.close();
    const statusEl = document.getElementById('connection-status');
    if (statusEl) statusEl.textContent = "Disconnected";
  }
  
  // Reset reconnect attempts
  reconnectAttempts = 0;
}

// Keep-alive mechanism to prevent connection timeout
function startKeepAlive() {
  // Clear any existing keep-alive
  if (keepAliveInterval) {
    clearInterval(keepAliveInterval);
  }
  
  // Send a ping every 2 minutes to keep connection alive
  keepAliveInterval = setInterval(() => {
    if (currentSessionId && MCP_SERVER && AUTH_TOKEN) {
      const messagesUrl = `${MCP_SERVER.replace('/sse', '')}/messages?sessionId=${currentSessionId}`;
      const pingRequest = {
        jsonrpc: "2.0",
        id: Date.now(),
        method: "ping",
        params: {}
      };
      
      fetch(messagesUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': getAuthHeader(),
          'Accept': 'application/json'
        },
        body: JSON.stringify(pingRequest)
      })
      .then(response => {
        if (!response.ok) {
          // If ping fails, attempt to reconnect
          attemptReconnect();
        }
      })
      .catch(error => {
        // If ping fails, attempt to reconnect
        attemptReconnect();
      });
    }
  }, 120000); // 2 minutes
}

// Attempt to reconnect with exponential backoff
function attemptReconnect() {
  if (reconnectAttempts >= maxReconnectAttempts) {
    logMessage("Connection lost - max reconnection attempts reached", "error");
    return;
  }
  
  reconnectAttempts++;
  const delay = Math.min(1000 * Math.pow(2, reconnectAttempts - 1), 30000); // Exponential backoff, max 30s
  
  logMessage(`Reconnecting in ${delay/1000}s (attempt ${reconnectAttempts}/${maxReconnectAttempts})`, "info");
  
  const statusEl = document.getElementById('connection-status');
  if (statusEl) statusEl.textContent = `Reconnecting (${reconnectAttempts}/${maxReconnectAttempts})`;
  
  setTimeout(() => {
    connectSSE();
  }, delay);
}

// Process tool execution response from SSE
/**
 * Handle a single tool execution response from SSE.
 * - Renders results (optionally silent for background updates)
 * - Triggers refresh logic after certain tools (e.g., update_connection_based_tool)
 * - Resolves/rejects any waiting Promises created by callToolAndWait
 */
function processToolExecutionResponse(result) {
  // Find the tool name from the tracked request
  const requestInfo = pendingToolRequests.get(result.id);
  if (!requestInfo) {
    return;
  }
  
  const { toolName, params, displayResult = true } = requestInfo;
  const rttMs = (typeof requestInfo.sentAt === 'number') ? (performance.now() - requestInfo.sentAt) : null;
  try { enhancedLog('INFO','TOOLS','Tool result', { id: result.id, toolName, elapsedMs: rttMs !== null ? rttMs.toFixed(2) : null, hasError: !!result.error }); } catch {}
  pendingToolRequests.delete(result.id); // Clean up
  
  // List of developer tools that should show toast notifications
  const isDeveloperTool = DEVELOPER_TOOL_NAMES.includes(toolName);
  
  // Only display result if requested (not for silent calls like toggle)
  if (displayResult) {
    displayToolResult(toolName, result);
    
    // Show toast for developer tools
    if (isDeveloperTool) {
      if (result.error) {
        showToast(`${toolName} failed: ${result.error.message || result.error}`, "error");
      } else {
        showToast(`${toolName} executed successfully`, "success");
      }
    }
  } else {
    // For silent calls, just log success/error and show toast
    if (result.error) {
      logMessage(`Tool ${toolName} failed: ${result.error.message || result.error}`, "error");
      showToast(`${toolName} failed: ${result.error.message || result.error}`, "error");
    } else {
      logMessage(`Tool ${toolName} executed successfully`, "success");
      showToast(`${toolName} updated successfully`, "success");
      
      // Special handling for get_connection_based_tools when loading for update_connection_based_tool
      if ((toolName === 'get_connection_based_tools') && window.loadingForUpdateTool) {
        window.loadingForUpdateTool = false;
        
        // Parse the tools data and populate the update_tool selector
        if (result.result && result.result.content && Array.isArray(result.result.content)) {
          try {
            const textContent = result.result.content.find(item => item.type === 'text');
            if (textContent && textContent.text) {
              const parsedTools = JSON.parse(textContent.text);
              if (Array.isArray(parsedTools)) {
                processGetToolsForUpdate(parsedTools);
              }
            }
          } catch (e) {
            logMessage(`Error parsing get_tools response for update_tool: ${e.message}`, "error");
          }
        }
      }
    }
  }

  // If a tool was updated, refresh tool lists so connection tools display correctly
  try {
    if (toolName === 'update_connection_based_tool') {
      // Refresh global tools (left panel)
      try { discoverTools(); } catch {}
      // Refresh drawer tools if the drawer is open
      try {
        const drawer = document.getElementById('tools-drawer');
        if (drawer && drawer.classList.contains('open')) {
          (async () => {
            try { await discoverToolsInDrawer(CLIENT_PHASE); } catch {}
            try { renderToolsListsInDrawer(); } catch {}
          })();
        }
      } catch {}
    }
  } catch {}

  // Send result to FileMaker
  // fmCallScript("HandleMCP_ToolResponse", JSON.stringify({
  //   tool: toolName,
  //   params: params,
  //   result: result
  // }));

  // Resolve or reject any awaiting callers
  try {
    if (requestInfo && (typeof requestInfo.resolve === 'function' || typeof requestInfo.reject === 'function')) {
      if (result && result.error) {
        if (typeof requestInfo.reject === 'function') requestInfo.reject(result);
      } else {
        if (typeof requestInfo.resolve === 'function') requestInfo.resolve(result);
      }
    }
  } catch (e) {
    // ignore resolution errors
  }
}

// Process tools response from SSE
/**
 * Handle tools/list response:
 * - Updates discoveredTools (global)
 * - Logs and refreshes UI (Overview, Drawer lists if open)
 * - Legacy panel rendering is no-op if not present
 */
function processToolsResponse(result) {
  const callId = trackCall('processToolsResponse', { 
    hasResult: !!result,
    toolCount: (result.result?.tools || []).length,
    source: (result && result.meta && result.meta.source === 'complete') ? 'complete' : 'list'
  });
  
  // Handle JSON-RPC response format
  const tools = result.result?.tools || [];
  // Determine source for debugging/merge policy: 'complete' comes from get_connection_based_tools merges
  const source = (result && result.meta && result.meta.source === 'complete') ? 'complete' : 'list';
  const nowTs = Date.now();
  
  enhancedLog('DEBUG', 'TOOLS', 'processToolsResponse: processing', {
    callId,
    source,
    toolCount: tools.length,
    completeLoaded: window.__completeToolsLoaded,
    phase: CLIENT_PHASE
  });
  const prevTools = Array.isArray(discoveredTools) ? discoveredTools : [];

  // New: visibility diagnostics
  const toolsListEl = document.getElementById('tools-list');
  const isImplPhase = (CLIENT_PHASE || '').toLowerCase() === 'implementation';
  try { console.debug('[Tools] processToolsResponse: pre-render state', { source, isImplPhase, completeLoaded: !!window.__completeToolsLoaded, toolsListMounted: !!toolsListEl }); } catch {}
  if (source === 'complete') {
    window.__completeToolsLoaded = true;
    window.__completeToolsTs = nowTs;
    try { console.debug('[Tools] processToolsResponse: COMPLETE dataset applied', { nowTs, __completeToolsTs: window.__completeToolsTs, phase: CLIENT_PHASE }); } catch {}
  } else {
    window.__toolsListTs = nowTs;
    try { console.debug('[Tools] processToolsResponse: LIST dataset applied', { nowTs, __toolsListTs: window.__toolsListTs, phase: CLIENT_PHASE }); } catch {}
  }

  if (tools && Array.isArray(tools) && tools.length > 0) {
    // If a basic list arrives after we have a complete dataset, merge instead of overwriting
    if (source === 'list' && window.__completeToolsLoaded) {
      discoveredTools = mergeToolLists(tools, discoveredTools || []);
      try {
        logMessage(`processToolsResponse: merged basic tools/list into complete set (after completeTs=${window.__completeToolsTs}, listTs=${window.__toolsListTs})`, 'info');
      } catch {}
    } else {
      // Initial list or authoritative complete dataset
      discoveredTools = tools; // Store tools globally
      try { console.debug('[Tools] discoveredTools set', { count: (discoveredTools || []).length, source }); } catch {}
    }
    
    // Diff logging between previous and new discoveredTools
    try {
      const prevMap = new Map((prevTools || []).map(t => [String(t.name || t.Name), t]));
      const nextMap = new Map((discoveredTools || []).map(t => [String(t.name || t.Name), t]));
      const added = [...nextMap.keys()].filter(k => !prevMap.has(k));
      const removed = [...prevMap.keys()].filter(k => !nextMap.has(k));
      const toggled = [...nextMap.keys()].filter(k => prevMap.has(k) && ((nextMap.get(k).Enabled !== false) !== (prevMap.get(k).Enabled !== false)));
      enhancedLog('INFO','TOOLS','tool set diff', { added, removed, enabledFlips: toggled });
    } catch {}
    
    // Separate developer tools from connection tools
    const developerTools = tools.filter(tool => DEVELOPER_TOOL_NAMES.includes(tool.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    const connectionTools = tools.filter(tool => !DEVELOPER_TOOL_NAMES.includes(tool.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    
    // Log all tools to ensure none are being filtered out
    logMessage(`processToolsResponse - All tools found: ${tools.map(t => `${t.name}(${t.Enabled !== false ? 'enabled' : 'disabled'})`).join(', ')}`, "info");
    logMessage(`processToolsResponse - Developer tools: ${developerTools.map(t => t.name).join(', ')}`, "info");
    logMessage(`processToolsResponse - Connection tools: ${connectionTools.map(t => t.name).join(', ')}`, "info");
    
    // Check for orphaned tools when no connections exist
    if (connectionTools.length > 0) {
      logMessage(`Found ${connectionTools.length} connection tools - checking for orphans...`, "info");
    }
    
    // Legacy management panel rendering removed; only update global dataset and refresh drawers/overview
    try {
      // Avoid re-rendering the Overview on tool payloads to prevent context list refetch loops
      const drawer = document.getElementById('tools-drawer');
      if (drawer && drawer.classList.contains('open')) { renderToolsListsInDrawer(); }
    } catch {}
    return;
  } else {
    const toolsList = document.getElementById('tools-list');
    if (toolsList) {
      toolsList.innerHTML = '<div class="no-tools">No tools found</div>';
    }
    logMessage("No tools found in response", "error");
  }
}

// Discover all tools using Claris MCP session-based messaging
/**
 * Discover tools for the global session:
 * - Sends tools/list to populate enabled tools
 * - Then calls get_connection_based_tools to enrich with IDs and disabled tools
 */
function discoverTools() {
  const callId = trackCall('discoverTools', { 
    isInitialized, 
    hasMCP_SERVER: !!MCP_SERVER, 
    hasAUTH_TOKEN: !!AUTH_TOKEN,
    currentSessionId: !!currentSessionId,
    completeToolsLoaded: window.__completeToolsLoaded,
    completeInFlight: window.__completeInFlight
  });
  
  // Throttle discover calls to avoid rapid-fire duplicates
  if (window.__discoverToolsLastCall && (Date.now() - window.__discoverToolsLastCall) < 800) {
    enhancedLog('DEBUG', 'TOOLS', 'discoverTools: throttled', { callId });
    return endCall(callId, 'throttled');
  }
  window.__discoverToolsLastCall = Date.now();

  if (!isInitialized || !MCP_SERVER || !AUTH_TOKEN) {
    enhancedLog('ERROR', 'TOOLS', 'discoverTools: Missing initialization', {
      isInitialized, hasMCP_SERVER: !!MCP_SERVER, hasAUTH_TOKEN: !!AUTH_TOKEN
    });
    return endCall(callId, false);
  }
  
  if (!currentSessionId) {
    enhancedLog('WARN', 'TOOLS', 'discoverTools: No sessionId, retrying', { 
      retryDelay: 500,
      callId 
    });
    logMessage("No session ID available for tools discovery, retrying shortly…", "info");
    setTimeout(() => {
      discoverTools();
    }, 500);
    return endCall(callId, 'retry');
  }
  
  // First get the standard tools list (enabled tools)
  const sessionId = currentSessionId;
  const messagesUrl = `${MCP_SERVER.replace('/sse', '')}/messages?sessionId=${sessionId}`;
  const toolsListRequest = {
    jsonrpc: "2.0",
    id: Date.now(),
    method: "tools/list",
    params: {}
  };

  // Reset complete tools flag only if we don't already have or are fetching a complete dataset
  if (!window.__completeToolsLoaded && !window.__completeInFlight) {
    window.__completeToolsLoaded = false;
    try { console.debug('[Tools] discoverTools: sent tools/list; marked __completeToolsLoaded=false'); } catch {}
  } else {
    try { console.debug('[Tools] discoverTools: skipping __completeToolsLoaded reset (completeLoaded or inFlight)', { completeLoaded: !!window.__completeToolsLoaded, inFlight: !!window.__completeInFlight }); } catch {}
  }
  
  fetch(messagesUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': getAuthHeader(),
      'Accept': 'application/json'
    },
    body: JSON.stringify(toolsListRequest)
  })
  .then(response => {
    if (!response.ok) {
      return response.text().then(errorText => {
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      });
    }
    
    return response.text();
  })
  .then(text => {
    if (text === "Accepted") {
      enhancedLog('INFO', 'TOOLS', 'discoverTools: tools/list accepted', { callId });
      logMessage("Tools discovery request sent, waiting for SSE response...", "info");
      
      // After tools/list is sent, also call get_tools to get ALL tools including disabled ones
      setTimeout(() => {
        if (!window.__completeToolsLoaded && !window.__completeInFlight) {
          enhancedLog('DEBUG', 'TOOLS', 'discoverTools: scheduling complete fetch', { callId });
          try { callGetToolsForComplete(); } catch {}
        } else {
          enhancedLog('DEBUG', 'TOOLS', 'discoverTools: skipping complete fetch', { 
            callId,
            completeLoaded: !!window.__completeToolsLoaded, 
            inFlight: !!window.__completeInFlight 
          });
        }
      }, 1000);
      endCall(callId, true);
    } else {
      enhancedLog('ERROR', 'TOOLS', 'discoverTools: unexpected response', { callId, response: text });
      logMessage(`Unexpected response: ${text}`, "error");
      endCall(callId, false);
    }
  })
  .catch(error => {
    enhancedLog('ERROR', 'TOOLS', 'discoverTools: request failed', { callId, error: error.message });
    logMessage(`Tools discovery error: ${error.message}`, "error");
    endCall(callId, false);
  });
}

// Call get_tools to get complete list including disabled tools
/**
 * Request the complete connection tool list (enabled + disabled) for the global session.
 * - Results are merged into discoveredTools via processToolExecutionResponse path
 */
function callGetToolsForComplete() {
  const callId = trackCall('callGetToolsForComplete', {
    hasSessionId: !!currentSessionId,
    completeInFlight: window.__completeInFlight,
    completeLoaded: window.__completeToolsLoaded
  });
  
  // Skip if already loaded or a request is in-flight
  if (window.__completeToolsLoaded || window.__completeInFlight) {
    enhancedLog('DEBUG', 'TOOLS', 'callGetToolsForComplete: skip (loaded or in-flight)', {
      callId,
      completeLoaded: !!window.__completeToolsLoaded,
      inFlight: !!window.__completeInFlight
    });
    return endCall(callId, 'skip');
  }

  if (!currentSessionId) {
    enhancedLog('ERROR', 'TOOLS', 'callGetToolsForComplete: no sessionId', { callId });
    logMessage("No session ID available for get_tools", "error");
    return endCall(callId, false);
  }
  
  const sessionId = currentSessionId;
  const messagesUrl = `${MCP_SERVER.replace('/sse', '')}/messages?sessionId=${sessionId}`;
  const getToolsRequest = {
    jsonrpc: "2.0",
    id: Date.now(),
    method: "tools/call",
    params: {
      name: "get_connection_based_tools",
      arguments: {}
    }
  };
  
  window.__completeInFlight = true;
  
  enhancedLog('INFO', 'TOOLS', 'callGetToolsForComplete: requesting complete tools', {
    callId,
    url: messagesUrl,
    sessionId,
    auth: (getAuthHeader() || '').split(' ')[0],
    CTX_ID,
    phase: CLIENT_PHASE,
    requestId: getToolsRequest.id
  });
  
  try {
    console.debug('[Tools] callGetToolsForComplete: posting get_connection_based_tools', {
      url: messagesUrl,
      sessionId,
      auth: (getAuthHeader() || '').split(' ')[0],
      CTX_ID,
      phase: CLIENT_PHASE,
      requestId: getToolsRequest.id,
      hasSession: !!sessionId,
      inFlight: true
    });
  } catch {}
  // Track this request
  pendingToolRequests.set(getToolsRequest.id, { toolName: 'get_connection_based_tools', params: {} });
  
  fetch(messagesUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': getAuthHeader(),
      'Accept': 'application/json'
    },
    body: JSON.stringify(getToolsRequest)
  })
  .then(response => {
    if (!response.ok) {
      return response.text().then(errorText => {
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      });
    }
    return response.text();
  })
  .then(text => {
    if (text === "Accepted") {
      logMessage("get_connection_based_tools request sent, waiting for complete tool list...", "info");
    } else {
      logMessage(`Unexpected get_connection_based_tools response: ${text}`, "error");
    }
  })
  .catch(error => {
    logMessage(`get_connection_based_tools error: ${error.message}`, "error");
    window.__completeInFlight = false;
    try { console.debug('[Tools] callGetToolsForComplete: error -> clear inFlight', { error: error.message }); } catch {}
  });
}

/**
 * Ensure the complete connection tool list (incl. disabled) is loaded for the global session.
 * Useful when a context enters Implementation so inactive tools are visible without manual action.
 */
function ensureCompleteToolsList({ retries = 20, delay = 250 } = {}) {
  if (window.__completeToolsLoaded || window.__completeInFlight) {
    try { console.debug('[Tools] ensureCompleteToolsList: skip (completeLoaded or inFlight)', { completeLoaded: !!window.__completeToolsLoaded, inFlight: !!window.__completeInFlight }); } catch {}
    return;
  }
  let attempts = 0;
  const tryCall = () => {
    if (window.__completeToolsLoaded) return;
    if (currentSessionId) {
      try { console.debug('[Tools] ensureCompleteToolsList: firing get_connection_based_tools', { attempts }); } catch {}
      try { callGetToolsForComplete(); } catch (e) { logMessage(`ensureCompleteToolsList error: ${e.message}`, 'error'); }
      return;
    }
    attempts++;
    if (attempts < retries) {
      setTimeout(tryCall, delay);
    } else {
      logMessage('ensureCompleteToolsList: sessionId not available; giving up', 'error');
    }
  };
  tryCall();
}

// Generate dynamic form for tool input schema
/**
 * Generate an HTML form for a tool based on its JSON Schema.
 * - Special-cases update_connection_based_tool, preflight_connection, add_connection, etc.
 * - Returns markup for the inspector (legacy or drawer)
 */
function generateToolForm(tool) {
  const schema = tool.inputSchema;
  const properties = schema.properties || {};
  const required = schema.required || [];
  
  let formHTML = `
    <div class="tool-info">
      <div class="tool-info-header">
        <h4>${tool.name}</h4>
        ${(DEVELOPER_TOOL_NAMES.includes(tool.name)) ? '' : `<button type="button" class="edit-tool-btn" onclick="editToolById('${tool.ID || ''}', '${tool.name}')">Edit</button>`}
      </div>
      <pre class="tool-description">${tool.description}</pre>
    </div>
    <form id="tool-form" onsubmit="executeTool(event, '${tool.name}')">
  `;
  
  // Special handling for update_connection_based_tool - replace entire form with selector
  if (tool.name === 'update_connection_based_tool') {
    return `
      <div class="tool-info">
        <h4>${tool.name}</h4>
        <pre class="tool-description">${tool.description}</pre>
      </div>
      ${generateUpdateToolSelector()}
    `;
  }
  
  // Add helpful hints for specific tools
  if (tool.name === 'add_connection') {
    formHTML += `
      <div style="background: #e7f3ff; border: 1px solid #b3d9ff; padding: 8px; margin-bottom: 12px; border-radius: 4px; font-size: 12px;">
        <strong>Tip:</strong> After adding a connection, the tools list will automatically refresh to show new connection-specific tools.
        ${window.FM_CONFIG && window.FM_CONFIG.SERVER ? '<br><strong>Auto-fill:</strong> FileMaker connection details will be pre-filled from configuration.' : ''}
      </div>
    `;
  }
  
  if (tool.name === 'preflight_connection') {
    formHTML += `
      <div style="background: #fff3cd; border: 1px solid #ffeaa7; padding: 8px; margin-bottom: 12px; border-radius: 4px; font-size: 12px;">
        <strong>Note:</strong> This will test connection capabilities and return available files, tables, and scripts.
        ${window.FM_CONFIG && window.FM_CONFIG.SERVER ? '<br><strong>Auto-fill:</strong> FileMaker connection details will be pre-filled from configuration.' : ''}
      </div>
    `;
  }
  
  if (tool.name === 'get_connections') {
    formHTML += `
      <div style="background: #fff3cd; border: 1px solid #ffeaa7; padding: 8px; margin-bottom: 12px; border-radius: 4px; font-size: 12px;">
        <strong>Note:</strong> This will show all configured connections and their associated tools.
      </div>
    `;
  }
  
  // Generate form fields based on schema
  Object.entries(properties).forEach(([fieldName, fieldSchema]) => {
    const isRequired = required.includes(fieldName);
    const fieldType = fieldSchema.type || 'string';
    
    // Determine if this field should be pre-filled from FM_CONFIG
    let defaultValue = '';
    if (window.FM_CONFIG && (tool.name === 'add_connection' || tool.name === 'preflight_connection')) {
      switch (fieldName.toLowerCase()) {
        case 'server':
        case 'domain':
        case 'host':
          defaultValue = window.FM_CONFIG.SERVER || '';
          break;
        case 'username':
        case 'user':
        case 'account':
          defaultValue = window.FM_CONFIG.USERNAME || '';
          break;
        case 'password':
        case 'pass':
          defaultValue = window.FM_CONFIG.PASSWORD || '';
          break;
        case 'database':
        case 'db':
        case 'file':
          defaultValue = window.FM_CONFIG.DATABASE || '';
          break;
      }
    }
    
    formHTML += `
      <div class="form-field">
        <label for="${fieldName}">
          ${fieldName}
          ${isRequired ? '<span class="required">*</span>' : ''}
        </label>
    `;
    
    if (fieldSchema.description) {
      formHTML += `<p class="field-description">${fieldSchema.description}</p>`;
    }
    
    // Generate appropriate input based on field type
    switch (fieldType) {
      case 'boolean':
        formHTML += `
          <select name="${fieldName}" ${isRequired ? 'required' : ''}>
            <option value="">Select...</option>
            <option value="true">True</option>
            <option value="false">False</option>
          </select>
        `;
        break;
      case 'number':
      case 'integer':
        formHTML += `
          <input type="number" name="${fieldName}" ${isRequired ? 'required' : ''} 
                 ${fieldType === 'integer' ? 'step="1"' : 'step="any"'} 
                 ${defaultValue ? `value="${defaultValue}"` : ''} autocorrect="off">
        `;
        break;
      case 'array': {
        // Set default empty array for scripts and tables in add_connection
        let arrayDefaultValue = defaultValue;
        if (tool.name === 'add_connection' && (fieldName.toLowerCase() === 'scripts' || fieldName.toLowerCase() === 'tables')) {
          arrayDefaultValue = arrayDefaultValue || '[]';
        }

        // Build a context-aware placeholder example
        const itemsType = fieldSchema.items && fieldSchema.items.type;
        const example = (() => {
          const lower = fieldName.toLowerCase();
          if (tool.name === 'add_connection' && (lower === 'scripts' || lower === 'tables')) {
            return '[{"Name":"ItemName"}]';
          }
          if (itemsType === 'object') return '[{"key":"value"}]';
          if (itemsType === 'number' || itemsType === 'integer') return '[1, 2, 3]';
          return '["arg1", "arg2"]';
        })();
        const placeholder = `Enter JSON array, e.g., ${example}`.replace(/"/g, '&quot;');

        formHTML += `
          <textarea name="${fieldName}" placeholder="${placeholder}" 
                    ${isRequired ? 'required' : ''} autocorrect="off" spellcheck="false">${arrayDefaultValue}</textarea>
          <small style="color: #6c757d; font-size: 11px;">Enter valid JSON array format</small>
        `;
        break;
      }
      case 'object':
        formHTML += `
          <textarea name="${fieldName}" placeholder="Enter JSON object, e.g., {&quot;key&quot;: &quot;value&quot;}" 
                    ${isRequired ? 'required' : ''} autocorrect="off" spellcheck="false">${defaultValue}</textarea>
          <small style="color: #6c757d; font-size: 11px;">Enter valid JSON object format</small>
        `;
        break;
      default: // string
        if (fieldSchema.maxLength && fieldSchema.maxLength > 100) {
          formHTML += `
            <textarea name="${fieldName}" ${isRequired ? 'required' : ''} 
                      ${fieldSchema.maxLength ? `maxlength="${fieldSchema.maxLength}"` : ''} 
                      autocorrect="off">${defaultValue}</textarea>
          `;
        } else {
          formHTML += `
            <input type="text" name="${fieldName}" ${isRequired ? 'required' : ''} 
                   ${fieldSchema.maxLength ? `maxlength="${fieldSchema.maxLength}"` : ''} 
                   ${defaultValue ? `value="${defaultValue}"` : ''} autocorrect="off">
          `;
        }
        break;
    }
    
    formHTML += `</div>`;
  });
  
  formHTML += `
      <div class="form-actions">
        <button type="submit">Execute Tool</button>
        <button type="button" onclick="showToolSchema('${tool.name}')">View Schema</button>
      </div>
    </form>
    <div id="tool-result" style="flex: 1; display: flex; flex-direction: column; min-height: 0;"></div>
  `;
  
  return formHTML;
}

// Execute a tool with form data
function executeTool(event, toolName) {
  event.preventDefault();
  
  // Disable submit button for add_connection to prevent multiple submissions
  const submitButton = event.target.querySelector('button[type="submit"]');
  if (toolName === 'add_connection' && submitButton) {
    submitButton.disabled = true;
    const originalText = submitButton.textContent;
    submitButton.textContent = 'Creating Connection...';
    
    // Re-enable after 5 seconds
    setTimeout(() => {
      submitButton.disabled = false;
      submitButton.textContent = originalText;
    }, 5000);
  }
  
  const formData = new FormData(event.target);
  const params = {};
  
  // Convert form data to proper types based on schema
  const tool = discoveredTools.find(t => t.name === toolName);
  if (!tool) {
    logMessage("Error: Tool not found", "error");
    return;
  }
  
  const properties = tool.inputSchema.properties || {};
  
  for (const [key, value] of formData.entries()) {
    if (value === '') continue; // Skip empty values
    
    const fieldSchema = properties[key];
    const fieldType = fieldSchema?.type || 'string';
    
    try {
      switch (fieldType) {
        case 'boolean':
          params[key] = value === 'true';
          break;
        case 'number':
          params[key] = parseFloat(value);
          break;
        case 'integer':
          params[key] = parseInt(value, 10);
          break;
        case 'array':
        case 'object':
          try {
            // Trim whitespace and validate non-empty
            const trimmedValue = value.trim();
            if (!trimmedValue) {
              // Skip empty values for optional fields
              break;
            }
            params[key] = JSON.parse(trimmedValue);
          } catch (parseError) {
            // Provide more helpful error message
            const errorMsg = parseError.message.includes('Unterminated string') 
              ? 'Unterminated string - check for missing quotes or escape characters'
              : parseError.message;
            throw new Error(`Invalid JSON in field "${key}": ${errorMsg}. Please check your JSON syntax.`);
          }
          break;
        default:
          params[key] = value;
          break;
      }
    } catch (e) {
      logMessage(`Error parsing ${key}: ${e.message}`, "error");
      return;
    }
  }
  
  // Execute the tool
  callTool(toolName, params);
}

async function executeToolInDrawer(event, toolName) {
  event.preventDefault();

  // Gather form data
  const formData = new FormData(event.target);

  // Prefer drawer dataset (context-scoped) for schema; fall back to global
  const globalAll = Array.isArray(discoveredTools) ? discoveredTools : [];
  const drawerAll = Array.isArray(drawerTools) ? drawerTools : [];
  const dataset = (drawerCompleteToolsLoaded && drawerAll.length)
    ? drawerAll
    : (window.__completeToolsLoaded && globalAll.length)
      ? globalAll
      : (drawerAll.length ? drawerAll : globalAll);

  const tool =
    (dataset.find(t => (t.name === toolName || t.Name === toolName))) ||
    (discoveredTools.find(t => t.name === toolName));

  if (!tool) {
    logMessage("Error: Tool not found for drawer execution", "error");
    return;
  }

  // Build params using the tool's schema for correct typing
  const schema = tool.inputSchema || tool.InputSchema || { properties: {}, required: [] };
  const properties = schema.properties || {};
  const required = schema.required || [];
  const params = {};

  for (const [key, value] of formData.entries()) {
    if (value === '') continue; // Skip empty values

    const fieldSchema = properties[key] || {};
    const fieldType = fieldSchema.type || 'string';

    try {
      switch (fieldType) {
        case 'boolean':
          params[key] = value === 'true';
          break;
        case 'number':
          params[key] = parseFloat(value);
          break;
        case 'integer':
          params[key] = parseInt(value, 10);
          break;
        case 'array':
        case 'object': {
          const trimmed = value.trim();
          if (!trimmed) break;
          params[key] = JSON.parse(trimmed);
          break;
        }
        default:
          params[key] = value;
      }
    } catch (e) {
      logMessage(`Error parsing ${key}: ${e.message}`, "error");
      showToast(`Error parsing ${key}: ${e.message}`, "error");
      return;
    }
  }

  // Auth routing policy:
  // - Use Static token ONLY when context is in deployment AND executing a connection tool (non-developer).
  // - All other cases must use the global Bearer session (callTool) and/or REST.
  const phaseLower = (window.__drawerPhaseOverride || CLIENT_PHASE || '').toLowerCase();
  const isConnectionTool = !DEVELOPER_TOOL_NAMES.includes(tool.name || tool.Name);

  if (phaseLower === 'deployment' && isConnectionTool) {
    // Ensure a drawer session exists for deployment; open on-demand using Static
    if ((!drawerSession || !drawerSession.id || drawerSession.ctxId !== String(CTX_ID)) && CTX_ID) {
      try {
        const details = await apiFetch(`/ctx/${CTX_ID}`);
        await ensureDrawerSessionForContext(details || {}, CTX_ID);
      } catch (e) {
        enhancedLog('WARN', 'TOOLS', 'Failed to ensure drawer session; falling back to Bearer', { error: e.message });
      }
    }
    if (drawerSession && drawerSession.id) {
      enhancedLog('INFO', 'TOOLS', 'Executing tool in drawer context (Static, deployment)', {
        toolName,
        ctxId: drawerSession.ctxId,
        route: 'drawer-static',
        hasSchema: !!(tool.inputSchema || tool.InputSchema)
      });
      callDrawerTool(toolName, params)
        .then(result => {
          // Render result into the same inspector container (#tool-result inside drawer-inspector)
          displayToolResult(toolName, result);
          showToast(`${toolName} executed (deployment)`, "success");
        })
        .catch(error => {
          logMessage(`Drawer tool execution failed: ${error.message || error}`, "error");
          showToast(`Drawer tool failed: ${error.message || error}`, "error");
        });
      return;
    }
  }

  // Default route: global Bearer
  enhancedLog('INFO', 'TOOLS', 'Executing tool via global session (Bearer)', { toolName, route: 'global-bearer' });
  callTool(toolName, params);
}

 // Call a tool via JSON-RPC
function callTool(toolName, params = {}) {
  return callToolInternal(toolName, params, true, false);
}

// Call a tool silently (don't display result in inspector)
function callToolSilently(toolName, params = {}) {
  return callToolInternal(toolName, params, false, false);
}

// Call a tool and return a Promise that resolves when SSE result arrives
function callToolAndWait(toolName, params = {}) {
  return callToolInternal(toolName, params, false, true);
}

// Internal tool calling function
/**
 * Core JSON-RPC tool invocation helper.
 * - Tracks requests for response matching
 * - Optionally displays results and/or returns a Promise that resolves on SSE response
 * - Always posts to the global /messages with currentSessionId
 */
function callToolInternal(toolName, params = {}, displayResult = true, returnPromise = false) {
  if (!isInitialized || !MCP_SERVER || !AUTH_TOKEN) {
    logMessage("Client not initialized", "error");
    return;
  }
  
  if (!currentSessionId) {
    logMessage("No session ID available for tool execution", "error");
    return;
  }
  
  const sessionId = currentSessionId;
  const messagesUrl = `${MCP_SERVER.replace('/sse', '')}/messages?sessionId=${sessionId}`;
  const requestId = Date.now();
  const jsonRpcRequest = {
    jsonrpc: "2.0",
    id: requestId,
    method: "tools/call",
    params: {
      name: toolName,
      arguments: params
    }
  };
  
  // Track this request with display preference; optionally attach promise resolvers
  let resolveFn = null, rejectFn = null, retPromise = undefined;
  if (returnPromise) {
    retPromise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
  }
  pendingToolRequests.set(requestId, { toolName, params, displayResult, resolve: resolveFn, reject: rejectFn, sentAt: performance.now() });
  
  logMessage(`Executing tool: ${toolName}`, "info");
  
  fetch(messagesUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': getAuthHeader(),
      'Accept': 'application/json'
    },
    body: JSON.stringify(jsonRpcRequest)
  })
  .then(response => {
    if (!response.ok) {
      return response.text().then(errorText => {
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      });
    }
    return response.text();
  })
  .then(text => {
    if (text === "Accepted") {
      logMessage(`Tool ${toolName} execution request sent, waiting for SSE response...`, "info");
    } else {
      logMessage(`Unexpected tool execution response: ${text}`, "error");
    }
  })
  .catch(error => {
    logMessage(`Tool execution failed: ${error.message}`, "error");
    
    // Send error to FileMaker
    // fmCallScript("HandleMCP_Error", `Tool execution failed: ${error.message}`);
  });

  return retPromise;
}

// Display tool execution result
function displayToolResult(toolName, result) {
  const resultDiv = document.getElementById('tool-result');
  if (!resultDiv) return;
  
  let resultHTML = `
    <div class="tool-result">
      <h4>Result for ${toolName}</h4>
  `;
  
  if (result.error) {
    resultHTML += `
      <div class="result-error">
        <strong>Error:</strong> ${result.error.message || result.error}
      </div>
    `;
    logMessage(`Tool ${toolName} failed: ${result.error.message || result.error}`, "error");
  } else if (result.result) {
    let displayResult = result.result;
    let parsedContent = null;
    
    // Special handling for tools that return nested content structures
    if (result.result.content && Array.isArray(result.result.content)) {
      try {
        const textContent = result.result.content.find(item => item.type === 'text');
        if (textContent && textContent.text) {
          parsedContent = JSON.parse(textContent.text);
          displayResult = parsedContent;
          
          // Log specific messages based on tool type
          if (toolName === 'get_connection_based_tools' || toolName === 'get_tools') {
            logMessage(`Found ${parsedContent.length} tools in get_connection_based_tools response`, "info");
            
            // Log tool names for debugging
            const toolNames = parsedContent.map(tool => tool.name || tool.Name).filter(Boolean);
            if (toolNames.length > 0) {
              logMessage(`Tool names: ${toolNames.join(', ')}`, "info");
            }
            
            // Process get_tools response - this has the complete list with IDs and enabled status
            if (Array.isArray(parsedContent) && parsedContent.length > 0) {
              // Parsed tool list received; proceeding to merge and display
              
              // Log all tools found including their enabled status
              logMessage(`get_connection_based_tools found ${parsedContent.length} tools: ${parsedContent.map(t => `${t.name}(${t.Enabled !== false ? 'enabled' : 'disabled'})`).join(', ')}`, "info");
              
              // Use get_connection_based_tools as the authoritative source and merge with basic tools from tools/list
              const mergedTools = mergeToolLists(discoveredTools, parsedContent);
              discoveredTools = mergedTools;
              window.__completeToolsLoaded = true;
              window.__completeToolsTs = Date.now();
              window.__completeInFlight = false;
              try { console.debug('[Tools] COMPLETE dataset merged via tool result', { count: mergedTools.length }); } catch {}
              
              // Re-process the tools display to show ALL tools including disabled ones
              processToolsResponse({ result: { tools: mergedTools }, meta: { source: 'complete' } });
              
              // Force update the left panel with the merged tools that include IDs
              setTimeout(() => {
                processToolsResponse({ result: { tools: mergedTools }, meta: { source: 'complete' } });
              }, 100);
              
              // Check for orphaned tools (tools that exist but have no parent connection)
              const orphanedTools = parsedContent.filter(tool => 
                !DEVELOPER_TOOL_NAMES.includes(tool.name || tool.Name)
              );
              
              if (orphanedTools.length > 0) {
                logMessage(`WARNING: Found ${orphanedTools.length} potentially orphaned tools`, "error");
                const orphanedNames = orphanedTools.map(tool => tool.name || tool.Name).join(', ');
                logMessage(`Orphaned tools: ${orphanedNames}`, "error");
                logMessage(`Use update_connection_based_tool to disable these tools or check for missing connections`, "info");
              }
            }
          } else if (toolName === 'get_connections') {
            const connections = parsedContent.connections || parsedContent || [];
            logMessage(`Found ${connections.length} connections in get_connections response`, "info");
            
            // Log connection details for debugging
            if (Array.isArray(connections) && connections.length > 0) {
              connections.forEach((conn, index) => {
                const connName = conn.name || conn.Name || `Connection ${index + 1}`;
                const scriptCount = (conn.scripts || []).length;
                const tableCount = (conn.tables || []).length;
                logMessage(`${connName}: ${scriptCount} scripts, ${tableCount} tables`, "info");
              });
            }
          } else if (toolName === 'get_user_profile' || toolName === 'retrieve_profile') {
            logMessage(`Retrieved profile data successfully`, "info");
          } else {
            logMessage(`Parsed nested response for ${toolName}`, "info");
          }
        }
      } catch (e) {
        logMessage(`Error parsing ${toolName} response: ${e.message}`, "error");
      }
    }
    
    // Special tabbed interface for get_connection_based_tools
    if ((toolName === 'get_connection_based_tools') && Array.isArray(parsedContent)) {
      // Check if there's already a tab selection to preserve
      const existingActiveTab = document.querySelector('.tab-btn.active');
      const isToolListActive = existingActiveTab && existingActiveTab.textContent.includes('Tool List');
      
      resultHTML += `
        <div class="result-success">
          <div class="tabs">
            <button class="tab-btn ${!isToolListActive ? 'active' : ''}" onclick="switchResultTab('raw-json')">Raw JSON</button>
            <button class="tab-btn ${isToolListActive ? 'active' : ''}" onclick="switchResultTab('tool-list')">Tool List</button>
          </div>
          <div class="tab-content ${!isToolListActive ? 'active' : ''}" id="raw-json-tab">
            <div class="json-viewer">${createCollapsibleJSON(displayResult)}</div>
          </div>
          <div class="tab-content ${isToolListActive ? 'active' : ''}" id="tool-list-tab">
            ${generateToolListView(parsedContent)}
          </div>
        </div>
      `;
    } else if (toolName === 'preflight_connection' && parsedContent) {
      // Special interface for preflight_connection with checkboxes
      resultHTML += `
        <div class="result-success">
          <div class="tabs">
            <button class="tab-btn active" onclick="switchResultTab('raw-json')">Raw JSON</button>
            <button class="tab-btn" onclick="switchResultTab('preflight-selector')">Connection Builder</button>
          </div>
          <div class="tab-content active" id="raw-json-tab">
            <div class="json-viewer">${createCollapsibleJSON(displayResult)}</div>
          </div>
          <div class="tab-content" id="preflight-selector-tab">
            ${generatePreflightSelector(parsedContent)}
          </div>
        </div>
      `;
    } else {
      resultHTML += `
        <div class="result-success">
          <div class="json-viewer">${createCollapsibleJSON(displayResult)}</div>
        </div>
      `;
    }
    
    logMessage(`Tool ${toolName} executed successfully`, "success");
    
    // If this was add_connection, automatically refresh tools and connections
    if (toolName === 'add_connection') {
      logMessage("Connection added successfully, refreshing tools...", "info");
      
      // Log the connection details for debugging
      if (displayResult && displayResult.connection) {
        const conn = displayResult.connection;
        logMessage(`Added connection: ${conn.name || 'unnamed'} to ${conn.domain}/${conn.database}`, "info");
        if (conn.scripts && conn.scripts.length > 0) {
          logMessage(`Configured scripts: ${conn.scripts.map(s => s.Name || s).join(', ')}`, "info");
        }
        if (conn.tables && conn.tables.length > 0) {
          logMessage(`Configured tables: ${conn.tables.map(t => t.Name || t).join(', ')}`, "info");
        }
      }
      
      // Parse the connection result to check for missing scripts
      try {
        const connectionData = JSON.parse(displayResult.content[0].text);
        const createdTools = connectionData.Tools || [];
        const createdToolNames = createdTools.map(tool => tool.Name);
        
        // Get the original script names from the add_connection params
        const requestInfo = pendingToolRequests.get(result.id);
        if (requestInfo && requestInfo.params.Scripts) {
          const requestedScripts = requestInfo.params.Scripts.map(s => s.Name);
          const missingScripts = requestedScripts.filter(scriptName => {
            const expectedToolName = scriptName.toLowerCase().replace(/([A-Z])/g, '_$1').replace(/^_/, '');
            return !createdToolNames.includes(expectedToolName);
          });
          
          if (missingScripts.length > 0) {
            logMessage(`WARNING: Scripts not found or inaccessible: ${missingScripts.join(', ')}`, "error");
            logMessage(`Check that these scripts exist and the account has proper permissions`, "error");
          }
          
          logMessage(`Successfully created tools: ${createdToolNames.join(', ')}`, "success");
        }
      } catch (e) {
        logMessage(`Could not parse connection result for script validation: ${e.message}`, "error");
      }
      
      setTimeout(() => {
        discoverTools();
      }, 1000); // Wait 1 second for server to process
    }
    
    // If this was get_connections, show connection count (fallback for non-nested responses)
    if (toolName === 'get_connections' && !result.result.content) {
      const connections = result.result.connections || result.result || [];
      logMessage(`Found ${connections.length} connections`, "info");
    }
  }
  
  resultHTML += `</div>`;
  resultDiv.innerHTML = resultHTML;
}

/* Show tool in inspector */
function showTool(toolName) {
  const tool = discoveredTools.find(t => t.name === toolName);
  if (!tool) return;

  // Prefer management inspector; fall back to drawer inspector if tools panel isn't mounted
  let inspector = document.getElementById('tool-inspector') || document.getElementById('drawer-inspector');
  if (!inspector) {
    // Try opening the drawer and retry shortly
    try { if (CTX_ID) openToolsDrawer(CTX_ID); } catch {}
    setTimeout(() => showTool(toolName), 200);
    return;
  }
  inspector.innerHTML = generateToolForm(tool);
}

/* Open the Update Tool UI pre-selected to this tool (by ID or name) */
function editToolById(toolId, toolName) {
  // Render the update_tool interface
  showTool('update_connection_based_tool');

  // Stash the target so the loader can auto-select it
  window.editTargetToolId = toolId || null;
  window.editTargetToolName = toolName || null;

  // Load the connection tools list and then auto-select
  setTimeout(() => {
    loadConnectionToolsForUpdate();
  }, 50);
}

// Show tool schema
function showToolSchema(toolName) {
  const tool = discoveredTools.find(t => (t.name === toolName || t.Name === toolName));
  if (!tool) return;

  // Prefer management inspector; fall back to drawer inspector.
  let inspector = document.getElementById('tool-inspector') || document.getElementById('drawer-inspector');
  if (!inspector) {
    // If neither inspector exists yet, try opening the drawer (if we have a context) and retry shortly.
    try { if (CTX_ID) openToolsDrawer(CTX_ID); } catch {}
    setTimeout(() => showToolSchema(toolName), 100);
    return;
  }

  const schema = tool.inputSchema || tool.InputSchema || {};
  inspector.innerHTML = `
    <div class="tool-info">
      <h4>${tool.name || tool.Name}</h4>
      <p class="tool-description">${tool.description || tool.Description || ''}</p>
    </div>
    <div class="schema-viewer">
      <h5>Input Schema:</h5>
      <div class="json-viewer">${createCollapsibleJSON(schema)}</div>
      <button onclick="showTool('${toolName}')">Back to Form</button>
    </div>
  `;
}

// Utility function for logging
function logMessage(message, type = "info") {
  // Lazy-create a hidden log container if the Activity Log is not rendered
  let logDiv = document.getElementById('messages');
  if (!logDiv) {
    try {
      logDiv = document.createElement('div');
      logDiv.id = 'messages';
      logDiv.className = 'log-container';
      logDiv.style.display = 'none'; // stays hidden when the full management panel isn't mounted
      document.body.appendChild(logDiv);
    } catch (e) {
      // As a last resort, write to console and bail out
      try { console[type === 'error' ? 'error' : (type === 'success' ? 'log' : 'info')](message); } catch {}
      return;
    }
  }

  const timestamp = new Date().toLocaleTimeString();
  const logId = `log-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

  // Truncate message for header display
  const shortMessage = message.length > 60 ? message.substring(0, 60) + '...' : message;

  // Determine type styling
  let typeClass = 'info';
  let typeLabel = 'INFO';
  if (type === 'error') {
    typeClass = 'error';
    typeLabel = 'ERROR';
  } else if (type === 'success') {
    typeClass = 'success';
    typeLabel = 'SUCCESS';
  }

  const logEntry = `
    <div class="log-entry ${typeClass}" onclick="toggleLogEntry('${logId}', event)" oncontextmenu="copyLogEntry('${logId}', event)">
      <div class="log-header">
        <span class="log-toggle collapsed" id="${logId}-toggle">▶</span>
        <span class="timestamp">${timestamp}</span>
        <span class="log-message">${shortMessage}</span>
        <span class="log-type ${typeClass}">${typeLabel}</span>
      </div>
      <div class="log-details" id="${logId}-details">
        <div class="full-message">${message}</div>
      </div>
    </div>
  `;

  logDiv.insertAdjacentHTML('afterbegin', logEntry);
}

// Clear log
function clearLog() {
  const el = document.getElementById('messages');
  if (el) el.innerHTML = '';
}

// FileMaker-callable function to execute tools
window.callToolFromFileMaker = function(toolName, paramsJson) {
  try {
    const params = paramsJson ? JSON.parse(paramsJson) : {};
    callTool(toolName, params);
  } catch (e) {
    logMessage(`Invalid parameters for ${toolName}: ${e.message}`, "error");
    // fmCallScript("HandleMCP_Error", `Invalid parameters: ${e.message}`);
  }
};

// Legacy category toggle removed (old management panel)

// Initialize draggable gutters
function initializeDraggableGutters() {
  const panel = document.getElementById('management-panel');
  if (!panel) return;
  
  const gutters = panel.querySelectorAll('.gutter');
  
  gutters.forEach(gutter => {
    let isResizing = false;
    let startX = 0;
    let startLeftWidth = 0;
    let startRightWidth = 0;
    
    gutter.addEventListener('mousedown', (e) => {
      // Check if this gutter is currently visible
      if (gutter.style.display === 'none') return;
      
      isResizing = true;
      startX = e.clientX;
      
      // Get current column widths
      const computedStyle = window.getComputedStyle(panel);
      const columns = computedStyle.gridTemplateColumns.split(' ');
      
      if (gutter.dataset.direction === 'left') {
        startLeftWidth = parseFloat(columns[0]);
        startRightWidth = parseFloat(columns[2]);
      } else if (gutter.dataset.direction === 'right' && columns.length >= 5) {
        startLeftWidth = parseFloat(columns[2]);
        startRightWidth = parseFloat(columns[4]);
      } else {
        // Right gutter not available in current layout
        return;
      }
      
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      
      e.preventDefault();
    });
    
    document.addEventListener('mousemove', (e) => {
      if (!isResizing) return;
      
      const deltaX = e.clientX - startX;
      const panelWidth = panel.offsetWidth;
      const gutterWidth = 12;
      
      // Get current column layout
      const computedStyle = window.getComputedStyle(panel);
      const columns = computedStyle.gridTemplateColumns.split(' ');
      
      if (gutter.dataset.direction === 'left') {
        // Resizing between tools and inspector
        const newLeftWidth = Math.max(200, Math.min(panelWidth * 0.6, startLeftWidth + deltaX));
        
        if (columns.length >= 5) {
          // 5-column layout (with activity log)
          const rightColumnWidth = columns[4];
          panel.style.gridTemplateColumns = `${newLeftWidth}px ${gutterWidth}px 1fr ${gutterWidth}px ${rightColumnWidth}`;
        } else {
          // 3-column layout (without activity log)
          panel.style.gridTemplateColumns = `${newLeftWidth}px ${gutterWidth}px 1fr`;
        }
      } else if (gutter.dataset.direction === 'right' && columns.length >= 5) {
        // Resizing between inspector and log (only in 5-column layout)
        const newRightWidth = Math.max(200, Math.min(panelWidth * 0.4, startRightWidth - deltaX));
        const leftColumnWidth = columns[0];
        
        panel.style.gridTemplateColumns = `${leftColumnWidth} ${gutterWidth}px 1fr ${gutterWidth}px ${newRightWidth}px`;
      }
      
      e.preventDefault();
    });
    
    document.addEventListener('mouseup', () => {
      if (isResizing) {
        isResizing = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
    });
  });
}

// Toggle log entry visibility
function toggleLogEntry(logId, event) {
  // Prevent toggling if this is a right-click (context menu)
  if (event && event.button === 2) {
    return;
  }
  
  const detailsDiv = document.getElementById(`${logId}-details`);
  const toggleIcon = document.getElementById(`${logId}-toggle`);
  const logEntry = detailsDiv.closest('.log-entry');
  
  if (!detailsDiv || !toggleIcon || !logEntry) return;
  
  const isExpanded = logEntry.classList.contains('expanded');
  
  if (isExpanded) {
    // Collapse
    logEntry.classList.remove('expanded');
    toggleIcon.classList.add('collapsed');
    toggleIcon.textContent = '▶';
  } else {
    // Expand
    logEntry.classList.add('expanded');
    toggleIcon.classList.remove('collapsed');
    toggleIcon.textContent = '▼';
  }
}

// Copy log entry content to clipboard
function copyLogEntry(logId, event) {
  event.preventDefault();
  event.stopPropagation();
  
  const fullMessageDiv = document.querySelector(`#${logId}-details .full-message`);
  if (!fullMessageDiv) return;
  
  const content = fullMessageDiv.textContent || '';
  
  // Open a centered copy modal. Copy must be triggered by a user click to satisfy browser security.
  showManualCopyInstructions(
    content,
    'Copy Log Entry',
    'Use the Copy button or select and copy the text below.'
  );
}

 // Fallback copy method
function fallbackCopyText(text) {
  // Do not attempt programmatic copy from right-click paths.
  // Simply open the friendly copy dialog so the user can click Copy (trusted activation).
  logMessage('Opening copy dialog (clipboard not available for this event)', 'info');
  showManualCopyInstructions(
    text || '',
    'Copy Content',
    'Use the Copy button or select and copy the text below.'
  );
}

// Disable a tool by ID
function disableTool(toolId, toolName) {
  if (confirm(`Are you sure you want to disable the tool "${toolName}"?`)) {
    const params = {
      ID: toolId,
      Enabled: false
    };
    
    logMessage(`Disabling tool: ${toolName} (ID: ${toolId})`, "info");
    callTool('update_connection_based_tool', params);
  }
}

// Delete a tool by ID (attempts to remove it completely)
function deleteTool(toolId, toolName) {
  if (confirm(`Are you sure you want to DELETE the tool "${toolName}"? This cannot be undone.`)) {
    // First try to get connections to find which connection owns this tool
    logMessage(`Attempting to delete tool: ${toolName} (ID: ${toolId})`, "info");
    
    // We'll need to refresh the connection that owns this tool to remove it
    // For now, let's try setting the tool to have no name/description to effectively "delete" it
    const params = {
      ID: toolId,
      Enabled: false,
      Name: "",
      Description: "DELETED",
      Title: "DELETED"
    };
    
    callTool('update_connection_based_tool', params);
  }
}

// Detect if a tool is auto-generated CRUD tool vs custom script tool
function isAutoGeneratedTool(tool) {
  const toolName = tool.name || tool.Name;
  const inputSchema = tool.InputSchema || tool.inputSchema;
  const description = tool.Description || tool.description;
  
  // 1. Pattern-based detection for CRUD operations
  const matchesCRUDPattern = /^(list|search|create|update|delete)_\w+_records?$/.test(toolName);
  
  // 2. Schema-based detection - check for OData properties (most reliable indicator)
  const hasODataSchema = inputSchema && inputSchema.properties && (
    inputSchema.properties.Top ||
    inputSchema.properties.Skip ||
    inputSchema.properties.Select ||
    inputSchema.properties.OrderBy ||
    inputSchema.properties.Filter
  );
  
  // 3. Description-based detection for templated descriptions
  const hasTemplatedDescription = description && (
    description.includes('using FileMaker\'s OData syntax') ||
    /^(Lists|searches for|create a|update a|delete a) records? in the \w+ table/.test(description)
  );
  
  // 4. Schema-based detection for script tools vs CRUD tools
  // Script tools either have isNullable properties OR use standard JSON Schema (no isOptional)
  // CRUD tools have isOptional with defaultValue
  const hasScriptToolSchema = inputSchema && inputSchema.properties && (
    // Has isNullable (new script tools like get_layouts)
    Object.values(inputSchema.properties).some(prop => prop.hasOwnProperty('isNullable')) ||
    // Uses standard JSON Schema with required array (like execute_sql)
    (inputSchema.required && !Object.values(inputSchema.properties).some(prop => prop.hasOwnProperty('isOptional')))
  );
  
  // Tool is auto-generated if it has clear CRUD indicators AND doesn't have script tool schema
  const isAutoGenerated = (matchesCRUDPattern || hasODataSchema || hasTemplatedDescription) && !hasScriptToolSchema;
  
  
  return isAutoGenerated;
}

// Merge tools from tools/list (basic definitions) with get_tools (complete with status)
function mergeToolLists(basicTools, completeTools) {
  const merged = [];
  const completeToolsMap = new Map();
  const basicToolsMap = new Map();
  
  // Create maps for easy lookup
  completeTools.forEach(tool => {
    completeToolsMap.set(tool.name || tool.Name, tool);
  });
  
  basicTools.forEach(tool => {
    basicToolsMap.set(tool.name, tool);
  });
  
  
  // Start with ALL tools from get_connection_based_tools (complete list) as the authoritative source
  completeTools.forEach(completeTool => {
    const toolName = completeTool.name || completeTool.Name;
    const basicTool = basicToolsMap.get(toolName);
    
    // CRITICAL: Always ensure ID is preserved from completeTool
    // Warn only for non-developer (connection) tools; developer tools often lack IDs by design
    if (!completeTool.ID && !DEVELOPER_TOOL_NAMES.includes(toolName)) {
      console.warn(`Tool ${toolName} from get_tools has no ID field:`, completeTool);
      logMessage(`WARNING: Tool ${toolName} from get_tools has no ID field`, "error");
    }
    
    if (basicTool) {
      // Merge basic tool definition with complete tool data
      const mergedTool = {
        // Start with basic tool properties
        ...basicTool,
        // Override with complete tool data (authoritative)
        ID: completeTool.ID, // CRITICAL: ID from get_tools
        Name: completeTool.Name || completeTool.name || basicTool.name,
        name: completeTool.name || completeTool.Name || basicTool.name,
        Title: completeTool.Title || basicTool.name,
        Description: completeTool.Description || basicTool.description,
        description: completeTool.Description || basicTool.description,
        InputSchema: completeTool.InputSchema || basicTool.inputSchema,
        inputSchema: completeTool.InputSchema || basicTool.inputSchema,
        Enabled: completeTool.Enabled !== undefined ? completeTool.Enabled : true // CRITICAL: Preserve boolean false, default to true if undefined
      };
      
      
      // Validate the merged tool has required fields
      // Skip error for developer tools which may legitimately have no IDs
      if (!mergedTool.ID && !DEVELOPER_TOOL_NAMES.includes(toolName)) {
        console.error(`Merged tool ${toolName} still has no ID:`, mergedTool);
        logMessage(`ERROR: Merged tool ${toolName} still has no ID`, "error");
      }
      
      merged.push(mergedTool);
    } else {
      // This tool exists in get_connection_based_tools but not in tools/list (likely auto-generated)
      const standaloneToolName = completeTool.name || completeTool.Name;
      const standaloneTool = {
        // Use both naming conventions for compatibility
        name: standaloneToolName,
        Name: standaloneToolName,
        description: completeTool.Description || `Executes the ${completeTool.Title || standaloneToolName} tool`,
        Description: completeTool.Description || `Executes the ${completeTool.Title || standaloneToolName} tool`,
        inputSchema: completeTool.InputSchema || {
          type: "object",
          properties: {
            scriptParameter: {
              type: "string"
            }
          },
          additionalProperties: false
        },
        InputSchema: completeTool.InputSchema || {
          type: "object",
          properties: {
            scriptParameter: {
              type: "string"
            }
          },
          additionalProperties: false
        },
        // CRITICAL: Preserve all fields from get_connection_based_tools
        ID: completeTool.ID,
        Enabled: completeTool.Enabled !== undefined ? completeTool.Enabled : true, // Preserve boolean false, default to true if undefined
        Title: completeTool.Title || standaloneToolName
      };
      
      
      // Validate the standalone tool has required fields (ignore developer tools without IDs)
      if (!standaloneTool.ID && !DEVELOPER_TOOL_NAMES.includes(standaloneToolName)) {
        console.error(`Standalone tool ${standaloneToolName} has no ID:`, standaloneTool);
        logMessage(`ERROR: Standalone tool ${standaloneToolName} has no ID`, "error");
      }
      
      merged.push(standaloneTool);
      logMessage(`Added missing tool from get_connection_based_tools: ${standaloneToolName} (ID: ${completeTool.ID}, Enabled: ${completeTool.Enabled})`, "info");
    }
  });
  
  // Add any basic tools that weren't in the complete list (shouldn't happen but just in case)
  basicTools.forEach(basicTool => {
    if (!completeToolsMap.has(basicTool.name)) {
      merged.push({
        ...basicTool,
        ID: basicTool.ID, // Preserve ID if it exists
        Enabled: basicTool.Enabled !== undefined ? basicTool.Enabled : true // Assume enabled if not specified
      });
      
    }
  });
  
  logMessage(`Merged tool lists: ${basicTools.length} basic + ${completeTools.length} complete = ${merged.length} total`, "info");
  logMessage(`Merged tool IDs: ${merged.map(t => `${t.name || t.Name}(${t.ID})`).join(', ')}`, "info");
  
  return merged;
}

// Generate tool list view for get_tools result
function generateToolListView(tools) {
  let html = `
    <div class="tool-search-container" style="margin-bottom: 12px;">
      <div class="search-container">
        <input type="text" id="tool-search" placeholder="Search tools..." 
               onkeyup="filterToolList()" 
               class="search-input"
               style="padding: 8px 28px 8px 12px; font-size: 13px;" 
               autocorrect="off" spellcheck="false">
        <button class="search-clear hidden" id="tool-search-clear" onclick="clearToolListSearch()" title="Clear search">×</button>
      </div>
    </div>
    <div class="tools-result-list" id="tools-result-list">
  `;
  
  // Sort tools alphabetically by name
  const sortedTools = tools.sort((a, b) => {
    const nameA = a.name || a.Name || '';
    const nameB = b.name || b.Name || '';
    return nameA.localeCompare(nameB);
  });
  
  sortedTools.forEach(tool => {
    const toolName = tool.name || tool.Name;
    const toolId = tool.ID;
    const isEnabled = tool.Enabled !== false;
    const desc = tool.Description || tool.description || '';
    const titleEsc = String(desc || toolName).replace(/"/g, '&quot;');
    
    html += `
      <div class="tool-result-item">
        <div class="tool-result-header" title="${titleEsc}" onclick="toggleToolEditor('${toolId}', '${toolName}')">
          <div class="tool-result-info">
            <span class="tool-result-name">${toolName}</span>
            <span class="tool-result-id">${toolId}</span>
          </div>
          <div class="tool-result-status">
            <span class="tool-enabled ${isEnabled ? 'enabled' : 'disabled'}" 
                  oncontextmenu="toggleToolEnabled(event, '${toolId}', '${toolName}', ${isEnabled})" 
                  title="Right-click to toggle enabled/disabled">
              ${isEnabled ? 'Enabled' : 'Disabled'}
            </span>
            <span class="tool-result-toggle" id="toggle-${toolId}">▼</span>
          </div>
        </div>
        <div class="tool-result-editor" id="editor-${toolId}" style="display: none;">
          ${generateToolEditor(tool)}
        </div>
      </div>
    `;
  });
  
  html += '</div>';
  return html;
}

// Generate tool editor form
function generateToolEditor(tool) {
  const toolId = tool.ID;
  const toolName = tool.name || tool.Name;
  
  
  // Get the current tool state from discoveredTools array (in case it was updated)
  const currentTool = discoveredTools.find(t => 
    (t.ID === toolId) || (t.name === toolName || t.Name === toolName)
  ) || tool;
  
  
  // Check if there's a matching FM tool
  const matchingFMTool = fmToolsData.find(fmTool => fmTool.Title === toolName);
  
  // Determine if this is an auto-generated CRUD tool vs a custom script tool
  const isAutoGeneratedCRUDTool = isAutoGeneratedTool(currentTool);
  
  let formHTML = `
    <form class="tool-editor-form" onsubmit="updateToolFromEditor(event, '${toolId}')">
      <div class="editor-field">
        <label>ID</label>
        <button type="button" onclick="copyToolId('${toolId}')" style="width: 100%; text-align: left; background-color: #f8f9fa; border: 1px solid #ced4da; padding: 8px 12px; border-radius: 4px; font-family: monospace; font-size: 12px; cursor: pointer; color: #495057;">${toolId}</button>
      </div>
  `;
  
  // Add "Update Tool from FM" button if there's a matching FM tool
  if (matchingFMTool) {
    formHTML += `
      <div class="editor-field">
        <button type="button" onclick="updateToolFromFM('${toolId}', '${toolName}')" style="width: 100%; background-color: #88A9C3; color: white; border: 1px solid #88A9C3; padding: 8px 12px; border-radius: 4px; font-size: 12px; cursor: pointer; margin-bottom: 12px;">
          Update Tool from FM
        </button>
      </div>
    `;
  }
  
  if (isAutoGeneratedCRUDTool) {
    // For table/container tools, make most fields read-only except Enabled
    formHTML += `
      <div class="editor-field">
        <label>Name</label>
        <input type="text" name="Name" value="${toolName}" maxlength="64" required>
      </div>
      
      <div class="editor-field">
        <label>Title</label>
        <input type="text" name="Title" value="${currentTool.Title || ''}" maxlength="64">
      </div>
      
      <div class="editor-field">
        <label>Enabled</label>
        <select name="Enabled">
          <option value="true" ${currentTool.Enabled !== false ? 'selected' : ''}>True</option>
          <option value="false" ${currentTool.Enabled === false ? 'selected' : ''}>False</option>
        </select>
      </div>
      
      <div class="editor-field">
        <label>Description</label>
        <textarea name="Description" maxlength="1024" rows="3">${currentTool.Description || ''}</textarea>
      </div>
      
      <div class="editor-field">
        <label>Input Schema (JSON)</label>
        <textarea name="InputSchema" rows="8" class="json-input">${JSON.stringify(currentTool.InputSchema || {}, null, 2)}</textarea>
      </div>
      
      <div class="editor-actions">
        <button type="submit">Update Tool</button>
        <button type="button" onclick="toggleToolEditor('${toolId}', '${toolName}')">Cancel</button>
      </div>
    `;
  } else {
    // For script tools, allow full editing
    formHTML += `
      <div class="editor-field">
        <label>Name</label>
        <input type="text" name="Name" value="${toolName}" maxlength="64" required>
      </div>
      
      <div class="editor-field">
        <label>Title</label>
        <input type="text" name="Title" value="${currentTool.Title || ''}" maxlength="64">
      </div>
      
      <div class="editor-field">
        <label>Enabled</label>
        <select name="Enabled">
          <option value="true" ${currentTool.Enabled !== false ? 'selected' : ''}>True</option>
          <option value="false" ${currentTool.Enabled === false ? 'selected' : ''}>False</option>
        </select>
      </div>
      
      <div class="editor-field">
        <label>Description</label>
        <textarea name="Description" maxlength="1024" rows="3">${currentTool.Description || ''}</textarea>
      </div>
      
      <div class="editor-field">
        <label>Input Schema (JSON)</label>
        <textarea name="InputSchema" rows="8" class="json-input">${JSON.stringify(currentTool.InputSchema || {}, null, 2)}</textarea>
      </div>
      
      <div class="editor-actions">
        <button type="submit">Update Tool</button>
        <button type="button" onclick="toggleToolEditor('${toolId}')">Cancel</button>
      </div>
    `;
  }
  
  formHTML += `</form>`;
  return formHTML;
}

// Switch between result tabs
function switchResultTab(tabName) {
  // Update tab buttons
  document.querySelectorAll('.tab-btn').forEach(btn => btn.classList.remove('active'));
  event.target.classList.add('active');
  
  // Update tab content
  document.querySelectorAll('.tab-content').forEach(content => content.classList.remove('active'));
  document.getElementById(`${tabName}-tab`).classList.add('active');
  
  // Focus on search field when switching to tool list tab
  if (tabName === 'tool-list') {
    setTimeout(() => {
      const searchInput = document.getElementById('tool-search');
      if (searchInput) {
        searchInput.focus();
      }
    }, 0);
  }
}

// Toggle tool editor visibility
function toggleToolEditor(toolId, toolName) {
  const editor = document.getElementById(`editor-${toolId}`);
  const toggle = document.getElementById(`toggle-${toolId}`);
  
  
  if (editor.style.display === 'none') {
    // When expanding, always regenerate the editor with current tool data
    const currentTool = discoveredTools.find(t => {
      // Try ID match first (most reliable)
      if (t.ID && t.ID === toolId) {
        return true;
      }
      // Fallback to name matching using the passed toolName
      if (toolName) {
        const currentToolName = t.name || t.Name;
        return currentToolName === toolName;
      }
      // Last resort: try matching toolId as name
      const currentToolName = t.name || t.Name;
      return currentToolName === toolId;
    });
    
    
    if (currentTool) {
      editor.innerHTML = generateToolEditor(currentTool);
    } else {
      logMessage(`ERROR: Tool ${toolId} not found when expanding editor`, "error");
    }
    
    editor.style.display = 'block';
    toggle.textContent = '▲';
  } else {
    editor.style.display = 'none';
    toggle.textContent = '▼';
  }
}

// Update tool from editor form
function updateToolFromEditor(event, toolId) {
  event.preventDefault();
  
  const formData = new FormData(event.target);
  const params = {
    ID: toolId
  };
  
  // Get form values
  for (const [key, value] of formData.entries()) {
    if (value === '') continue; // Skip empty values
    
    switch (key) {
      case 'Enabled':
        params[key] = value === 'true';
        break;
      case 'InputSchema':
        try {
          params[key] = JSON.parse(value);
        } catch (e) {
          logMessage(`Invalid JSON in InputSchema: ${e.message}`, "error");
          return;
        }
        break;
      default:
        params[key] = value;
        break;
    }
  }
  
  logMessage(`Updating tool ${toolId} with new properties`, "info");
  
  // Use silent tool call to avoid showing result in inspector
  callToolSilently('update_connection_based_tool', params);
  
  // Close the editor after submitting
  const toolName = discoveredTools.find(t => t.ID === toolId)?.name || discoveredTools.find(t => t.ID === toolId)?.Name;
  toggleToolEditor(toolId, toolName);
}

// Filter tool list based on search input
function filterToolList() {
  const searchInput = document.getElementById('tool-search');
  const clearButton = document.getElementById('tool-search-clear');
  const toolsList = document.getElementById('tools-result-list');
  
  if (!searchInput || !toolsList) return;
  
  const searchTerm = searchInput.value.toLowerCase();
  
  // Show/hide clear button
  if (clearButton) {
    if (searchTerm) {
      clearButton.classList.remove('hidden');
    } else {
      clearButton.classList.add('hidden');
    }
  }
  
  const toolItems = toolsList.querySelectorAll('.tool-result-item');
  
  toolItems.forEach(item => {
    const toolName = item.querySelector('.tool-result-name');
    const toolId = item.querySelector('.tool-result-id');
    
    if (toolName && toolId) {
      const nameText = toolName.textContent.toLowerCase();
      const idText = toolId.textContent.toLowerCase();
      
      if (nameText.includes(searchTerm) || idText.includes(searchTerm)) {
        item.style.display = 'block';
      } else {
        item.style.display = 'none';
      }
    }
  });
}

// Legacy management panel filter removed

// Copy tool ID to clipboard
function copyToolId(toolId) {
  // Create a temporary textarea to copy the ID
  const tempTextarea = document.createElement('textarea');
  tempTextarea.value = toolId;
  document.body.appendChild(tempTextarea);
  tempTextarea.select();
  tempTextarea.setSelectionRange(0, 99999); // For mobile devices
  
  try {
    document.execCommand('copy');
    // Show brief success feedback
    const btn = event.target;
    const originalText = btn.textContent;
    const originalBg = btn.style.backgroundColor;
    btn.textContent = 'Copied!';
    btn.style.backgroundColor = '#88A9C3';
    setTimeout(() => {
      btn.textContent = originalText;
      btn.style.backgroundColor = originalBg;
    }, 1000);
    
    logMessage(`Copied tool ID to clipboard: ${toolId}`, "info");
  } catch (err) {
    logMessage(`Failed to copy tool ID: ${err.message}`, "error");
  } finally {
    document.body.removeChild(tempTextarea);
  }
}

// Show toast notification
function showToast(message, type = "info", duration = 3000) {
  // Create toast container if it doesn't exist
  let toastContainer = document.getElementById('toast-container');
  if (!toastContainer) {
    toastContainer = document.createElement('div');
    toastContainer.id = 'toast-container';
    toastContainer.className = 'toast-container';
    document.body.appendChild(toastContainer);
  }
  
  // Create toast element
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `
    <div class="toast-content">
      <span class="toast-message">${message}</span>
      <button class="toast-close" onclick="this.parentElement.parentElement.remove()">×</button>
    </div>
  `;
  
  // Add toast to container
  toastContainer.appendChild(toast);
  
  // Animate in
  setTimeout(() => {
    toast.classList.add('toast-show');
  }, 10);
  
  // Auto remove after duration
  setTimeout(() => {
    toast.classList.remove('toast-show');
    setTimeout(() => {
      if (toast.parentElement) {
        toast.remove();
      }
    }, 300);
  }, duration);
}

// Toggle activity log visibility
function toggleActivityLog() {
  const panel = document.getElementById('management-panel');
  const logSection = panel.querySelector('.log-section');
  const rightGutter = panel.querySelector('.gutter-right');
  
  if (logSection.style.display === 'none') {
    // Show log section
    logSection.style.display = 'flex';
    rightGutter.style.display = 'block';
    panel.style.gridTemplateColumns = '350px 12px 1fr 12px 300px';
  } else {
    // Hide log section
    logSection.style.display = 'none';
    rightGutter.style.display = 'none';
    panel.style.gridTemplateColumns = '350px 12px 1fr';
  }
}

// Make functions global
window.connectSSE = connectSSE;
window.disconnect = disconnect;
window.discoverTools = discoverTools;
window.executeTool = executeTool;
window.showTool = showTool;
window.showToolSchema = showToolSchema;
window.clearLog = clearLog;
window.toggleLogEntry = toggleLogEntry;
window.copyLogEntry = copyLogEntry;
window.disableTool = disableTool;
window.deleteTool = deleteTool;
window.switchResultTab = switchResultTab;
window.toggleToolEditor = toggleToolEditor;
window.updateToolFromEditor = updateToolFromEditor;
window.toggleJSON = toggleJSON;
window.copyJSON = copyJSON;
window.filterToolList = filterToolList;
window.startContextDrag = startContextDrag;
window.startBranchDrag = startBranchDrag;
window.onDragOverPhaseCell = onDragOverPhaseCell;
window.onDragLeavePhaseCell = onDragLeavePhaseCell;
window.onDropPhaseCell = onDropPhaseCell;
// Legacy management panel clear-search removed

// Clear tool list search
function clearToolListSearch() {
  const searchInput = document.getElementById('tool-search');
  const clearButton = document.getElementById('tool-search-clear');
  
  if (searchInput) {
    searchInput.value = '';
    searchInput.focus();
  }
  
  if (clearButton) {
    clearButton.classList.add('hidden');
  }
  
  // Re-run filter to show all tools
  filterToolList();
}

// Generate preflight connection selector interface
function generatePreflightSelector(preflightData) {
  
  let html = `
    <div class="preflight-selector">
      <div class="preflight-header">
        <h4>Select Database and Configure Connection</h4>
        <p>Choose a database, then select which tables and scripts to include in your new connection.</p>
      </div>
      <div class="preflight-content">
  `;
  
  // Handle databases structure
  let databases = [];
  
  if (preflightData.Databases && Array.isArray(preflightData.Databases)) {
    databases = preflightData.Databases;
  } else {
    // Fallback for single database or different structure
    databases = [{
      Name: preflightData.database || preflightData.Database || 'Default Database',
      Tables: preflightData.tables || preflightData.Tables || [],
      Scripts: preflightData.scripts || preflightData.Scripts || []
    }];
  }
  
  logMessage(`Found ${databases.length} databases in preflight data`, 'info');
  
  if (databases.length === 0) {
    html += `
      <div class="preflight-section">
        <div class="debug-info" style="background-color: #fff3cd; border: 1px solid #ffeaa7; padding: 12px; border-radius: 4px;">
          <h5 style="color: #856404; margin: 0 0 8px 0;">No Databases Found</h5>
          <p style="margin: 0; font-size: 12px; color: #856404;">
            No databases found in preflight response. 
            <br>Raw data keys: ${Object.keys(preflightData).join(', ')}
            <br>Check the server response format.
          </p>
        </div>
      </div>
    `;
  } else {
    // Database selection dropdown
    html += `
      <div class="preflight-section">
        <div class="section-header">
          <h5>Select Database</h5>
        </div>
        <div class="database-selector">
          <select id="database-select" onchange="updateDatabaseSelection()" style="width: 100%; padding: 8px; margin-bottom: 16px;">
            <option value="">Choose a database...</option>
    `;
    
    databases.forEach((database, index) => {
      const dbName = database.Name || `Database ${index + 1}`;
      html += `<option value="${index}">${dbName}</option>`;
    });
    
    html += `
          </select>
        </div>
      </div>
      
      <div id="database-content" style="display: none;">
        <!-- Tables and scripts will be populated here -->
      </div>
    `;
    
    // Store databases data for JavaScript access
    html += `
      <script type="application/json" id="preflight-databases-data">
        ${JSON.stringify(databases)}
      </script>
    `;
  }
  
  // Connection preview and create button
  html += `
      </div>
      <div class="preflight-footer">
        <div class="connection-preview">
          <h5>Selected Items</h5>
          <div class="preview-content">
            <div class="preview-section">
              <strong>Tables:</strong> <span id="selected-tables-preview">None selected</span>
            </div>
            <div class="preview-section">
              <strong>Scripts:</strong> <span id="selected-scripts-preview">None selected</span>
            </div>
          </div>
        </div>
        <div class="preflight-actions">
          <button type="button" onclick="createConnectionFromPreflight()" class="create-connection-btn">
            Create Connection with Selected Items
          </button>
        </div>
      </div>
    </div>
  `;
  
  return html;
}

// Update database selection and show corresponding tables/scripts
function updateDatabaseSelection() {
  const select = document.getElementById('database-select');
  const contentDiv = document.getElementById('database-content');
  const dataScript = document.getElementById('preflight-databases-data');
  
  if (!select || !contentDiv || !dataScript) return;
  
  const selectedIndex = select.value;
  
  if (selectedIndex === '') {
    contentDiv.style.display = 'none';
    return;
  }
  
  try {
    const databases = JSON.parse(dataScript.textContent);
    const selectedDatabase = databases[parseInt(selectedIndex)];
    
    if (!selectedDatabase) return;
    
    const tables = selectedDatabase.Tables || [];
    const scripts = selectedDatabase.Scripts || [];
    
    let html = '';
    
    // Tables section
    if (tables.length > 0) {
      html += `
        <div class="preflight-section">
          <div class="section-header">
            <h5>Tables (${tables.length})</h5>
            <div class="selection-controls">
              <button type="button" onclick="selectAllTables(true)" class="select-btn">Select All</button>
              <button type="button" onclick="selectAllTables(false)" class="select-btn">Clear All</button>
            </div>
          </div>
          <div class="preflight-search-container">
            <div class="search-container">
              <input type="text" id="preflight-tables-search" placeholder="Search tables..." onkeyup="filterPreflightTables()" class="search-input" autocorrect="off" spellcheck="false">
              <button class="search-clear hidden" id="preflight-tables-clear" onclick="clearPreflightTablesSearch()" title="Clear search">×</button>
            </div>
          </div>
          <div class="preflight-items" id="preflight-tables">
      `;
      
      tables.forEach((table, index) => {
        const tableName = table.name || table.Name || table;
        html += `
          <div class="preflight-item">
            <label class="preflight-checkbox">
              <input type="checkbox" name="table" value="${tableName}" onchange="updateConnectionPreview()">
              <span class="checkmark"></span>
              <span class="item-name">${tableName}</span>
            </label>
          </div>
        `;
      });
      
      html += `
          </div>
        </div>
      `;
    }
    
    // Scripts section
    if (scripts.length > 0) {
      html += `
        <div class="preflight-section">
          <div class="section-header">
            <h5>Scripts (${scripts.length})</h5>
            <div class="selection-controls">
              <button type="button" onclick="selectAllScripts(true)" class="select-btn">Select All</button>
              <button type="button" onclick="selectAllScripts(false)" class="select-btn">Clear All</button>
            </div>
          </div>
          <div class="preflight-search-container">
            <div class="search-container">
              <input type="text" id="preflight-scripts-search" placeholder="Search scripts..." onkeyup="filterPreflightScripts()" class="search-input" autocorrect="off" spellcheck="false">
              <button class="search-clear hidden" id="preflight-scripts-clear" onclick="clearPreflightScriptsSearch()" title="Clear search">×</button>
            </div>
          </div>
          <div class="preflight-items" id="preflight-scripts">
      `;
      
      scripts.forEach((script, index) => {
        const scriptName = script.name || script.Name || script;
        html += `
          <div class="preflight-item">
            <label class="preflight-checkbox">
              <input type="checkbox" name="script" value="${scriptName}" onchange="updateConnectionPreview()">
              <span class="checkmark"></span>
              <span class="item-name">${scriptName}</span>
            </label>
          </div>
        `;
      });
      
      html += `
          </div>
        </div>
      `;
    }
    
    // Show message if no tables or scripts
    if (tables.length === 0 && scripts.length === 0) {
      html += `
        <div class="preflight-section">
          <div class="debug-info" style="background-color: #fff3cd; border: 1px solid #ffeaa7; padding: 12px; border-radius: 4px;">
            <h5 style="color: #856404; margin: 0 0 8px 0;">No Tables or Scripts</h5>
            <p style="margin: 0; font-size: 12px; color: #856404;">
              This database contains no accessible tables or scripts.
            </p>
          </div>
        </div>
      `;
    }
    
    contentDiv.innerHTML = html;
    contentDiv.style.display = 'block';
    
    // Update preview
    updateConnectionPreview();
    
    logMessage(`Selected database: ${selectedDatabase.Name} (${tables.length} tables, ${scripts.length} scripts)`, 'info');
    
  } catch (e) {
    logMessage(`Error updating database selection: ${e.message}`, 'error');
  }
}

// Select/deselect all tables
function selectAllTables(select) {
  const checkboxes = document.querySelectorAll('#preflight-tables input[type="checkbox"]');
  checkboxes.forEach(checkbox => {
    checkbox.checked = select;
  });
  updateConnectionPreview();
}

// Select/deselect all scripts
function selectAllScripts(select) {
  const checkboxes = document.querySelectorAll('#preflight-scripts input[type="checkbox"]');
  checkboxes.forEach(checkbox => {
    checkbox.checked = select;
  });
  updateConnectionPreview();
}

// Update the connection preview
function updateConnectionPreview() {
  const selectedTables = Array.from(document.querySelectorAll('#preflight-tables input[type="checkbox"]:checked'))
    .map(cb => cb.value);
  const selectedScripts = Array.from(document.querySelectorAll('#preflight-scripts input[type="checkbox"]:checked'))
    .map(cb => cb.value);
  
  const tablesPreview = document.getElementById('selected-tables-preview');
  const scriptsPreview = document.getElementById('selected-scripts-preview');
  
  if (tablesPreview) {
    tablesPreview.textContent = selectedTables.length > 0 ? selectedTables.join(', ') : 'None selected';
  }
  
  if (scriptsPreview) {
    scriptsPreview.textContent = selectedScripts.length > 0 ? selectedScripts.join(', ') : 'None selected';
  }
}

// Filter tables in preflight selector
function filterPreflightTables() {
  const input = document.getElementById('preflight-tables-search');
  const clearButton = document.getElementById('preflight-tables-clear');
  const list = document.getElementById('preflight-tables');
  if (!input || !list) return;

  const term = (input.value || '').toLowerCase();
  if (clearButton) {
    if (term) clearButton.classList.remove('hidden');
    else clearButton.classList.add('hidden');
  }

  const items = list.querySelectorAll('.preflight-item');
  items.forEach(item => {
    const nameEl = item.querySelector('.item-name');
    const name = (nameEl ? nameEl.textContent : '').toLowerCase();
    item.style.display = name.includes(term) ? 'flex' : 'none';
  });
}

// Clear tables search
function clearPreflightTablesSearch() {
  const input = document.getElementById('preflight-tables-search');
  const clearButton = document.getElementById('preflight-tables-clear');
  if (input) {
    input.value = '';
    input.focus();
  }
  if (clearButton) {
    clearButton.classList.add('hidden');
  }
  filterPreflightTables();
}

// Filter scripts in preflight selector
function filterPreflightScripts() {
  const input = document.getElementById('preflight-scripts-search');
  const clearButton = document.getElementById('preflight-scripts-clear');
  const list = document.getElementById('preflight-scripts');
  if (!input || !list) return;

  const term = (input.value || '').toLowerCase();
  if (clearButton) {
    if (term) clearButton.classList.remove('hidden');
    else clearButton.classList.add('hidden');
  }

  const items = list.querySelectorAll('.preflight-item');
  items.forEach(item => {
    const nameEl = item.querySelector('.item-name');
    const name = (nameEl ? nameEl.textContent : '').toLowerCase();
    item.style.display = name.includes(term) ? 'flex' : 'none';
  });
}

// Clear scripts search
function clearPreflightScriptsSearch() {
  const input = document.getElementById('preflight-scripts-search');
  const clearButton = document.getElementById('preflight-scripts-clear');
  if (input) {
    input.value = '';
    input.focus();
  }
  if (clearButton) {
    clearButton.classList.add('hidden');
  }
  filterPreflightScripts();
}

// Create connection from preflight selections
function createConnectionFromPreflight() {
  const databaseSelect = document.getElementById('database-select');
  const dataScript = document.getElementById('preflight-databases-data');
  
  if (!databaseSelect || databaseSelect.value === '') {
    logMessage('Please select a database first', 'error');
    return;
  }
  
  const selectedTables = Array.from(document.querySelectorAll('#preflight-tables input[type="checkbox"]:checked'))
    .map(cb => ({ Name: cb.value }));
  const selectedScripts = Array.from(document.querySelectorAll('#preflight-scripts input[type="checkbox"]:checked'))
    .map(cb => ({ Name: cb.value }));
  
  if (selectedTables.length === 0 && selectedScripts.length === 0) {
    logMessage('Please select at least one table or script to create a connection', 'error');
    return;
  }
  
  // Get selected database info
  let selectedDatabase = null;
  try {
    const databases = JSON.parse(dataScript.textContent);
    selectedDatabase = databases[parseInt(databaseSelect.value)];
  } catch (e) {
    logMessage('Error getting selected database information', 'error');
    return;
  }
  
  // Find the add_connection tool
  const addConnectionTool = discoveredTools.find(t => t.name === 'add_connection');
  if (!addConnectionTool) {
    logMessage('add_connection tool not found in discoveredTools; attempting to refresh tools', 'error');
    try { discoverTools(); } catch {}
    setTimeout(() => {
      const retry = discoveredTools.find(t => t.name === 'add_connection');
      if (!retry) {
        logMessage('add_connection still not available after refresh', 'error');
      } else {
        logMessage('add_connection found after refresh; proceeding', 'success');
        showTool('add_connection');
      }
    }, 500);
    return;
  }
  
  // Show the add_connection tool in the appropriate inspector (drawer if available)
  const drawer = document.getElementById('tools-drawer');
  const drawerOpen = !!(drawer && drawer.classList.contains('open'));
  const mainInspector = document.getElementById('tool-inspector');

  if (drawerOpen || !mainInspector) {
    // Ensure drawer is open, then render in drawer
    if (!drawerOpen) { try { openToolsDrawer(CTX_ID); } catch {} }
    logMessage('Opening add_connection tool in drawer for prefill', 'info');
    setTimeout(() => { try { showToolInDrawer('add_connection'); } catch (e) {} }, 50);
  } else {
    logMessage('Opening add_connection tool in management inspector for prefill', 'info');
    showTool('add_connection');
  }

  // Wait for the form to render, then pre-fill it robustly and focus Name
  waitForElement('#tool-form', 3000).then(() => {
    logMessage('add_connection form detected; prefilling tables/scripts/database', 'info');
    preflightFillConnectionForm(selectedTables, selectedScripts, selectedDatabase);
    try {
      const form = document.getElementById('tool-form');
      const nameField = form.querySelector('input[name="Name"], input[name="name"]') || form.querySelector('input[type="text"]');
      if (nameField) {
        nameField.focus();
        nameField.select();
        logMessage('Focused add_connection Name field', 'info');
      } else {
        logMessage('Name field not found to focus', 'error');
      }
    } catch (e) {
      logMessage(`Error focusing Name field: ${e.message}`, 'error');
    }
  }).catch(() => {
    logMessage('add_connection form not found after timeout; could not pre-fill tables/scripts', 'error');
  });

  logMessage(`Pre-filling add_connection for database "${selectedDatabase.Name}" with ${selectedTables.length} tables and ${selectedScripts.length} scripts`, 'info');
}

// Pre-fill the add_connection form with preflight selections
function preflightFillConnectionForm(selectedTables, selectedScripts, selectedDatabase) {
  const form = document.getElementById('tool-form');
  if (!form) {
    logMessage('Could not find add_connection form to pre-fill', 'error');
    return;
  }

  // Fill database field if available
  if (selectedDatabase) {
    const databaseField = form.querySelector('input[name="Database"], input[name="database"], textarea[name="Database"], textarea[name="database"]');
    if (databaseField) {
      databaseField.value = selectedDatabase.Name;
      logMessage(`Set Database field to "${selectedDatabase.Name}"`, 'info');
    } else {
      logMessage('Database field not found to pre-fill', 'error');
    }
  }

  // Fill tables field (robust selector and fallback)
  let tablesField =
    form.querySelector('textarea[name="Tables"], textarea[name="tables"]') ||
    Array.from(form.querySelectorAll('textarea')).find(t => {
      const n = (t.getAttribute('name') || '').toLowerCase();
      return n.includes('table');
    });

  if (tablesField && Array.isArray(selectedTables) && selectedTables.length > 0) {
    tablesField.value = JSON.stringify(selectedTables, null, 2);
    logMessage(`Filled Tables with ${selectedTables.length} entries`, 'info');
  } else if (!tablesField) {
    logMessage('Tables textarea not found in add_connection form', 'error');
  } else {
    logMessage('No Tables selected; skipping Tables prefill', 'info');
  }

  // Fill scripts field (robust selector and fallback)
  let scriptsField =
    form.querySelector('textarea[name="Scripts"], textarea[name="scripts"]') ||
    Array.from(form.querySelectorAll('textarea')).find(t => {
      const n = (t.getAttribute('name') || '').toLowerCase();
      return n.includes('script');
    });

  if (scriptsField && Array.isArray(selectedScripts) && selectedScripts.length > 0) {
    scriptsField.value = JSON.stringify(selectedScripts, null, 2);
    logMessage(`Filled Scripts with ${selectedScripts.length} entries`, 'info');
  } else if (!scriptsField) {
    logMessage('Scripts textarea not found in add_connection form', 'error');
  } else {
    logMessage('No Scripts selected; skipping Scripts prefill', 'info');
  }

  // Focus Name field if present
  const nameField = form.querySelector('input[name="Name"], input[name="name"]') || form.querySelector('input[type="text"]');
  if (nameField) {
    try { nameField.focus(); nameField.select(); } catch {}
  }

  logMessage('Pre-filled connection form with selected database, tables and scripts', 'success');
}

// Wait for a DOM element to appear within a timeout
function waitForElement(selector, timeout = 2000, interval = 50) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const el = document.querySelector(selector);
      if (el) {
        clearInterval(timer);
        resolve(el);
      } else if (Date.now() - start >= timeout) {
        clearInterval(timer);
        reject(new Error(`Timeout waiting for ${selector}`));
      }
    }, interval);
  });
}

function filterAvailableTools() {}
function clearAvailableToolsSearch() {}
window.filterAvailableTools = filterAvailableTools;
window.clearAvailableToolsSearch = clearAvailableToolsSearch;
window.clearToolListSearch = clearToolListSearch;
window.copyToolId = copyToolId;
window.editToolById = editToolById;
// Toggle tool enabled status via right-click
function toggleToolEnabled(event, toolId, toolName, currentEnabled) {
  event.preventDefault(); // Prevent context menu
  event.stopPropagation(); // Prevent triggering the header click
  
  const newEnabled = !currentEnabled;
  const params = {
    ID: toolId,
    Enabled: newEnabled
  };
  
  
  logMessage(`${newEnabled ? 'Enabling' : 'Disabling'} tool: ${toolName} (ID: ${toolId})`, "info");
  
  // Call update_tool but don't display the result in the inspector
  callToolSilently('update_connection_based_tool', params);
  // Schedule a global complete tools refresh after propagation delay
  setTimeout(() => { try { callGetToolsForComplete(); } catch {} }, 500);

  // Indicate pending state and wait for SSE response to refresh lists
  const enabledSpan = event.target;
  enabledSpan.textContent = 'Updating…';
  enabledSpan.style.pointerEvents = 'none';
  enabledSpan.title = 'Updating…';
  // Keep current color while pending
  enabledSpan.className = `tool-enabled ${currentEnabled ? 'enabled' : 'disabled'}`;
}

// Get FileMaker tools data
function getFMTools() {
  logMessage("Requesting FileMaker tools data...", "info");
  
  // Try multiple approaches to call FileMaker script
  let scriptCalled = false;
  
  // Method 1: Direct FileMaker.PerformScript
  if (window.FileMaker && typeof window.FileMaker.PerformScript === "function") {
    try {
      window.FileMaker.PerformScript("GetFMTools", "");
      logMessage("Called GetFMTools via FileMaker.PerformScript", "info");
      scriptCalled = true;
    } catch (error) {
      // Silent failure, try next method
    }
  }
  
  // Method 1b: FileMaker.PerformScriptWithOption as alternative
  if (!scriptCalled && window.FileMaker && typeof window.FileMaker.PerformScriptWithOption === "function") {
    try {
      window.FileMaker.PerformScriptWithOption("GetFMTools", "", 0);
      logMessage("Called GetFMTools via FileMaker.PerformScriptWithOption", "info");
      scriptCalled = true;
    } catch (error) {
      // Silent failure, try next method
    }
  }
  
  // Method 2: webkit messageHandlers (try generic handler)
  if (!scriptCalled && window.webkit && window.webkit.messageHandlers) {
    try {
      // Try direct GetFMTools handler
      if (window.webkit.messageHandlers.GetFMTools) {
        window.webkit.messageHandlers.GetFMTools.postMessage("");
        logMessage("Called GetFMTools via webkit messageHandlers.GetFMTools", "info");
        scriptCalled = true;
      }
      // Try generic handler if available
      else if (window.webkit.messageHandlers.FileMakerScript) {
        window.webkit.messageHandlers.FileMakerScript.postMessage({
          script: "GetFMTools",
          parameter: ""
        });
        logMessage("Called GetFMTools via webkit messageHandlers.FileMakerScript", "info");
        scriptCalled = true;
      }
    } catch (error) {
      // Silent failure, try next method
    }
  }
  
  // Method 3: Use existing fmCallScript function as fallback
  if (!scriptCalled) {
    try {
      const callId = fmCallScript("GetFMTools", "");
      logMessage(`Called GetFMTools via fmCallScript with ID: ${callId}`, "info");
      scriptCalled = true;
    } catch (error) {
      logMessage(`fmCallScript failed: ${error.message}`, "error");
    }
  }
  
  if (!scriptCalled) {
    logMessage("Failed to call GetFMTools script - no available methods worked", "error");
  }
}

// Called by FileMaker script with tools data
window.receiveFMToolsData = function(toolsDataJson) {
  try {
    const toolsData = JSON.parse(toolsDataJson);
    fmToolsData = toolsData;
    
    
    logMessage(`Received ${toolsData.length} tools from FileMaker`, "success");
    
    // Log the tool names for debugging
    const toolNames = toolsData.map(tool => tool.Title).join(', ');
    logMessage(`FM Tool names: ${toolNames}`, "info");
    
    
    // Update button text with count
    updateFMToolsButtonText();
    
    showToast(`Loaded ${toolsData.length} FileMaker tools`, "success");
  } catch (e) {
    logMessage(`Error parsing FileMaker tools data: ${e.message}`, "error");
    showToast("Failed to load FileMaker tools", "error");
  }
};

// Update tool from FileMaker data
function updateToolFromFM(toolId, toolName) {
  const matchingFMTool = fmToolsData.find(fmTool => fmTool.Name === toolName);
  
  if (!matchingFMTool) {
    logMessage(`No matching FileMaker tool found for ${toolName}`, "error");
    return;
  }
  
  // First, populate the form fields with FileMaker data to show visual feedback
  const form = document.getElementById('update-tool-form');
  if (form) {
    // Populate Name field
    const nameField = form.querySelector('input[name="Name"]');
    if (nameField) {
      nameField.value = matchingFMTool.Name;
    }
    
    // Populate Title field
    const titleField = form.querySelector('input[name="Title"]');
    if (titleField) {
      titleField.value = matchingFMTool.Title || '';
    }
    
    // Populate Enabled field
    const enabledField = form.querySelector('select[name="Enabled"]');
    if (enabledField) {
      enabledField.value = matchingFMTool.Enabled ? 'true' : 'false';
    }
    
    // Populate Description field
    const descriptionField = form.querySelector('textarea[name="Description"]');
    if (descriptionField) {
      // Handle escape sequences in description text
      let description = matchingFMTool.Description || '';
      // Replace literal \r\n, \n, and \r with actual line breaks
      description = description.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\r/g, '\n');
      descriptionField.value = description;
    }
    
    // Populate InputSchema field
    const inputSchemaField = form.querySelector('textarea[name="InputSchema"]');
    if (inputSchemaField) {
      inputSchemaField.value = JSON.stringify(matchingFMTool.InputSchema || {}, null, 2);
    }
    
    logMessage(`Populated form fields with FileMaker data for ${toolName}`, "success");
    showToast(`Form updated with FileMaker data for ${toolName}`, "success");
  } else {
    // Fallback: if no form found, execute the update directly
    const params = {
      ID: toolId,
      Title: matchingFMTool.Title,
      Description: matchingFMTool.Description,
      Enabled: matchingFMTool.Enabled,
      InputSchema: matchingFMTool.InputSchema
    };
    
    logMessage(`Updating tool ${toolName} from FileMaker data (no form found)`, "info");
    
    // Use silent tool call to avoid showing result in inspector
    callToolSilently('update_connection_based_tool', params);
    
    // Close the editor after submitting if we're in the tool list view
    if (typeof toggleToolEditor === 'function') {
      toggleToolEditor(toolId);
    }
  }
}

// Update the Get FM Tools button text with count
function updateFMToolsButtonText() {
  const button = document.getElementById('get-fm-tools-btn');
  if (button) {
    if (fmToolsData.length > 0) {
      button.textContent = `Get FM Tools (${fmToolsData.length})`;
    } else {
      button.textContent = 'Get FM Tools';
    }
  }
}

// Generate tool selector for update_tool
function generateUpdateToolSelector() {
  return `
    <div style="background: #e7f3ff; border: 1px solid #b3d9ff; padding: 8px; margin-bottom: 12px; border-radius: 4px; font-size: 12px;">
      <strong>Note:</strong> Click "Load Connection Tools" to fetch all available tools with IDs for updating.
    </div>
    <div class="form-field">
      <button type="button" onclick="loadConnectionToolsForUpdate()" style="width: 100%; background-color: #88A9C3; color: white; border: 1px solid #88A9C3; padding: 8px 12px; border-radius: 4px; font-size: 12px; cursor: pointer; margin-bottom: 12px;">
        Load Connection Tools
      </button>
    </div>
    <div id="tool-selector-container" style="display: none;">
      <div class="form-field">
        <label for="tool-selector">Select Tool to Update</label>
        <select id="tool-selector" onchange="populateUpdateToolForm()" style="margin-bottom: 12px;">
          <option value="">Choose a tool...</option>
        </select>
      </div>
    </div>
    <div id="tool-update-fields" style="display: none;">
      <!-- Tool fields will be populated here -->
    </div>
  `;
}

// Populate update tool form when a tool is selected
function populateUpdateToolForm() {
  const selector = document.getElementById('tool-selector');
  const fieldsContainer = document.getElementById('tool-update-fields');
  
  if (!selector || !fieldsContainer) return;
  
  const selectedOption = selector.options[selector.selectedIndex];
  
  if (!selectedOption.value) {
    fieldsContainer.style.display = 'none';
    return;
  }
  
  try {
    const toolData = JSON.parse(selectedOption.getAttribute('data-tool'));
    const toolName = toolData.name || toolData.Name;
    const toolId = toolData.ID;
    
    // Check if there's a matching FM tool
    const matchingFMTool = fmToolsData.find(fmTool => fmTool.Name === toolName);
    
    // Determine if this is an auto-generated CRUD tool vs a custom script tool
    const isAutoGeneratedCRUDTool = isAutoGeneratedTool(toolData);
    
    let fieldsHTML = `
      <form id="update-tool-form" onsubmit="executeUpdateTool(event, '${toolId}')">
        <div class="form-field">
          <label>ID (Read-only)</label>
          <input type="text" name="ID" value="${toolId}" readonly style="background-color: #e9ecef; color: #6c757d;">
        </div>
    `;
    
    // Add "Update Tool from FM" button if there's a matching FM tool
    if (matchingFMTool) {
      fieldsHTML += `
        <div class="form-field">
          <button type="button" onclick="updateToolFromFM('${toolId}', '${toolName}')" style="width: 100%; background-color: #88A9C3; color: white; border: 1px solid #88A9C3; padding: 8px 12px; border-radius: 4px; font-size: 12px; cursor: pointer; margin-bottom: 12px;">
            Update Tool from FM
          </button>
        </div>
      `;
    }
    
    if (isAutoGeneratedCRUDTool) {
      // For CRUD tools, allow editing of all fields except ID
      fieldsHTML += `
        <div class="form-field">
          <label>Name</label>
          <input type="text" name="Name" value="${toolName}" maxlength="64" required>
        </div>
        
        <div class="form-field">
          <label>Title</label>
          <input type="text" name="Title" value="${toolData.Title || ''}" maxlength="64">
        </div>
        
        <div class="form-field">
          <label>Enabled</label>
          <select name="Enabled">
            <option value="true" ${toolData.Enabled !== false ? 'selected' : ''}>True</option>
            <option value="false" ${toolData.Enabled === false ? 'selected' : ''}>False</option>
          </select>
        </div>
        
        <div class="form-field">
          <label>Description</label>
          <textarea name="Description" maxlength="1024" rows="3">${(toolData.Description || '').replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\r/g, '\n')}</textarea>
        </div>
        
        <div class="form-field">
          <label>Input Schema (JSON)</label>
          <textarea name="InputSchema" rows="8" class="json-input">${JSON.stringify(toolData.InputSchema || {}, null, 2)}</textarea>
        </div>
      `;
    } else {
      // For script tools, allow full editing
      fieldsHTML += `
        <div class="form-field">
          <label>Name</label>
          <input type="text" name="Name" value="${toolName}" maxlength="64" required>
        </div>
        
        <div class="form-field">
          <label>Title</label>
          <input type="text" name="Title" value="${toolData.Title || ''}" maxlength="64">
        </div>
        
        <div class="form-field">
          <label>Enabled</label>
          <select name="Enabled">
            <option value="true" ${toolData.Enabled !== false ? 'selected' : ''}>True</option>
            <option value="false" ${toolData.Enabled === false ? 'selected' : ''}>False</option>
          </select>
        </div>
        
        <div class="form-field">
          <label>Description</label>
          <textarea name="Description" maxlength="1024" rows="3">${(toolData.Description || '').replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\r/g, '\n')}</textarea>
        </div>
        
        <div class="form-field">
          <label>Input Schema (JSON)</label>
          <textarea name="InputSchema" rows="8" class="json-input">${JSON.stringify(toolData.InputSchema || {}, null, 2)}</textarea>
        </div>
      `;
    }
    
    fieldsHTML += `
        <div class="form-actions">
          <button type="submit">Update Tool</button>
          <button type="button" onclick="clearUpdateToolForm()">Clear Selection</button>
        </div>
      </form>
    `;
    
    fieldsContainer.innerHTML = fieldsHTML;
    fieldsContainer.style.display = 'block';
    
    logMessage(`Loaded tool data for: ${toolName} (ID: ${toolId})`, "info");
    
  } catch (e) {
    logMessage(`Error loading tool data: ${e.message}`, "error");
    fieldsContainer.style.display = 'none';
  }
}

/* Load connection tools for update_connection_based_tool using get_connection_based_tools */
function loadConnectionToolsForUpdate() {
  logMessage("Loading connection tools for update...", "info");
  
  // Call get_tools to get complete list with IDs
  callToolSilently('get_connection_based_tools', {});
  
  // Store a flag to know we're loading for update_tool
  window.loadingForUpdateTool = true;
}

/* Process get_connection_based_tools response specifically for update_connection_based_tool */
function processGetToolsForUpdate(tools) {
  const selectorContainer = document.getElementById('tool-selector-container');
  const toolSelector = document.getElementById('tool-selector');
  
  if (!selectorContainer || !toolSelector) return;
  
  // Filter to only connection tools (tools with IDs that aren't developer tools)
  const connectionTools = tools.filter(tool => 
    tool.ID && !DEVELOPER_TOOL_NAMES.includes(tool.Name || tool.name)
  );
  
  if (connectionTools.length === 0) {
    logMessage("No connection tools found with IDs", "error");
    showToast("No connection tools available for updating", "error");
    return;
  }
  
  // Sort tools alphabetically by name
  const sortedTools = connectionTools.sort((a, b) => {
    const nameA = (a.Name || a.name || '').toLowerCase();
    const nameB = (b.Name || b.name || '').toLowerCase();
    return nameA.localeCompare(nameB);
  });
  
  // Clear existing options except the first one
  toolSelector.innerHTML = '<option value="">Choose a tool...</option>';
  
  // Add tools to selector
  sortedTools.forEach(tool => {
    const toolName = tool.Name || tool.name;
    const toolId = tool.ID;
    const isEnabled = tool.Enabled !== false;
    const statusText = isEnabled ? 'Enabled' : 'Disabled';
    
    const option = document.createElement('option');
    option.value = toolId;
    option.setAttribute('data-tool', JSON.stringify(tool));
    option.textContent = `${toolName} (${statusText})`;
    toolSelector.appendChild(option);
  });
  
  // Show the selector container
  selectorContainer.style.display = 'block';

  // If invoked from the inspector "Edit" button, auto-select the target tool
  if (window.editTargetToolId || window.editTargetToolName) {
    const targetId = window.editTargetToolId;
    const targetName = window.editTargetToolName;
    let selected = false;

    if (targetId) {
      toolSelector.value = targetId;
      selected = toolSelector.value === targetId;
    }

    if (!selected && targetName) {
      const option = Array.from(toolSelector.options).find(opt => {
        try {
          const t = JSON.parse(opt.getAttribute('data-tool') || '{}');
          return (t.Name || t.name) === targetName;
        } catch {
          return false;
        }
      });
      if (option) {
        toolSelector.value = option.value;
        selected = true;
      }
    }

    if (selected) {
      populateUpdateToolForm();
      window.editTargetToolId = null;
      window.editTargetToolName = null;
      showToast('Loaded editor for selected tool', 'success', 2000);
    }
  }
  
  logMessage(`Loaded ${connectionTools.length} connection tools for updating`, "success");
  showToast(`Loaded ${connectionTools.length} connection tools`, "success");
}

window.getFMTools = getFMTools;
window.updateToolFromFM = updateToolFromFM;
window.receiveFMToolsData = receiveFMToolsData;
window.updateFMToolsButtonText = updateFMToolsButtonText;
window.updateDatabaseSelection = updateDatabaseSelection;
window.selectAllTables = selectAllTables;
window.selectAllScripts = selectAllScripts;
window.updateConnectionPreview = updateConnectionPreview;
window.filterPreflightTables = filterPreflightTables;
window.filterPreflightScripts = filterPreflightScripts;
window.clearPreflightTablesSearch = clearPreflightTablesSearch;
window.clearPreflightScriptsSearch = clearPreflightScriptsSearch;
window.createConnectionFromPreflight = createConnectionFromPreflight;
window.toggleToolEnabled = toggleToolEnabled;
window.showToast = showToast;
window.copyFromOpenCopyModal = copyFromOpenCopyModal;
// Execute update tool from the update_tool form
function executeUpdateTool(event, toolId) {
  event.preventDefault();
  
  const formData = new FormData(event.target);
  const params = {
    ID: toolId
  };
  
  // Convert form data to proper types
  for (const [key, value] of formData.entries()) {
    if (value === '' || key === 'ID') continue; // Skip empty values and ID (already set)
    
    try {
      switch (key) {
        case 'Enabled':
          params[key] = value === 'true';
          break;
        case 'InputSchema':
          try {
            // Trim whitespace and validate non-empty
            const trimmedValue = value.trim();
            if (trimmedValue) {
              params[key] = JSON.parse(trimmedValue);
            }
          } catch (parseError) {
            const errorMsg = parseError.message.includes('Unterminated string') 
              ? 'Unterminated string - check for missing quotes or escape characters'
              : parseError.message;
            throw new Error(`Invalid JSON in InputSchema: ${errorMsg}. Please check your JSON syntax.`);
          }
          break;
        default:
          params[key] = value;
          break;
      }
    } catch (e) {
      logMessage(`Error parsing ${key}: ${e.message}`, "error");
      showToast(`Error parsing ${key}: ${e.message}`, "error");
      return;
    }
  }
  
  logMessage(`Updating tool ${toolId} with parameters: ${JSON.stringify(params)}`, "info");
  
  // Execute the update_tool
  callTool('update_connection_based_tool', params);
  
  // Clear the form after successful submission
  setTimeout(() => {
    clearUpdateToolForm();
  }, 1000);
}

// Clear update tool form selection
function clearUpdateToolForm() {
  const selector = document.getElementById('tool-selector');
  const fieldsContainer = document.getElementById('tool-update-fields');
  
  if (selector) {
    selector.value = '';
  }
  
  if (fieldsContainer) {
    fieldsContainer.style.display = 'none';
    fieldsContainer.innerHTML = '<!-- Tool fields will be populated here -->';
  }
  
  logMessage('Cleared tool selection', 'info');
}

window.populateUpdateToolForm = populateUpdateToolForm;
window.loadConnectionToolsForUpdate = loadConnectionToolsForUpdate;
window.clearUpdateToolForm = clearUpdateToolForm;
window.executeUpdateTool = executeUpdateTool;

/* -------------------- Tools Bottom Drawer (Workspace) -------------------- */
function buildToolsDrawerIfNeeded() {
  if (document.getElementById('tools-drawer')) return;

  const drawer = document.createElement('div');
  drawer.id = 'tools-drawer';
  drawer.className = 'tools-drawer';
  drawer.innerHTML = `
    <div class="drawer-handle" id="tools-drawer-handle" title="Drag to resize">
      <div class="drawer-grip"></div>
    </div>
    <div class="drawer-header">
      <div class="ctx-summary" id="tools-drawer-summary">No Context Selected</div>
      <div class="drawer-controls">
        <button class="secondary" style="width:auto" onclick="getFMTools()">Get FM Tools</button>
        <button class="secondary" style="width:auto" onclick="closeToolsDrawer()">Close</button>
      </div>
    </div>
    <div class="drawer-content">
      <div class="drawer-top">
        <div class="drawer-tools-grid">
          <div class="drawer-tools-group">
            <div class="drawer-tools-heading">Developer Tools</div>
            <div class="drawer-tools-list drawer-drop-target" id="drawer-dev-tools" ondragover="onToolListDragOver(event)" ondragleave="onToolListDragLeave(event)" ondrop="onToolListDrop(event,'dev')"></div>
          </div>
          <div class="drawer-gutter-vert" id="drawer-gutter-vert"></div>
          <div class="drawer-tools-group">
            <div class="drawer-tools-heading">Connection Tools</div>
            <div class="drawer-tools-list drawer-drop-target" id="drawer-conn-tools" ondragover="onToolListDragOver(event)" ondragleave="onToolListDragLeave(event)" ondrop="onToolListDrop(event,'conn')"></div>
          </div>
        </div>
      </div>
      <div class="drawer-gutter-horz" id="drawer-gutter-horz"></div>
      <div class="drawer-inspector drawer-drop-target" id="drawer-inspector" ondragover="onInspectorDragOver(event)" ondragleave="onInspectorDragLeave(event)" ondrop="onInspectorDrop(event)">
        <div class="no-selection" style="color:#6c757d;font-size:12px;">Select a tool to view details</div>
      </div>
    </div>
  `;
  document.body.appendChild(drawer);

  // Resizing via handle
  const handle = drawer.querySelector('#tools-drawer-handle');
  let startY = 0;
  let startH = 0;
  let dragging = false;

  function onMove(e) {
    if (!dragging) return;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    const delta = startY - clientY;
    let newH = Math.min(window.innerHeight, Math.max(220, startH + delta));
    drawer.style.height = `${newH}px`;
  }
  function onUp() {
    if (!dragging) return;
    dragging = false;
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.removeEventListener('touchmove', onMove);
    document.removeEventListener('touchend', onUp);
    // Close if too small
    const h = drawer.getBoundingClientRect().height;
    if (h < 240) {
      closeToolsDrawer();
    }
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  }
  function onDown(e) {
    dragging = true;
    startY = e.touches ? e.touches[0].clientY : e.clientY;
    startH = drawer.getBoundingClientRect().height;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onUp);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'ns-resize';
    e.preventDefault();
  }
  handle.addEventListener('mousedown', onDown);
  handle.addEventListener('touchstart', onDown, { passive: false });

  // Initialize vertical gutter between Developer and Connection tool lists
  (function initVerticalDrawerGutter() {
    const grid = drawer.querySelector('.drawer-tools-grid');
    const vGutter = drawer.querySelector('#drawer-gutter-vert');
    const devList = drawer.querySelector('#drawer-dev-tools');
    const connList = drawer.querySelector('#drawer-conn-tools');
    const devGroup = devList ? devList.closest('.drawer-tools-group') : null;
    const connGroup = connList ? connList.closest('.drawer-tools-group') : null;
    if (!grid || !vGutter || !devGroup || !connGroup) return;

    const gutterW = 8;
    // Initialize split to 50/50
    const gridRect = grid.getBoundingClientRect();
    const leftInit = Math.round((gridRect.width - gutterW) / 2);
    grid.style.gridTemplateColumns = `${leftInit}px ${gutterW}px 1fr`;

    let dragging = false;
    let startX = 0;
    let startLeft = 0;
    let gridW = 0;

    function onVDown(e) {
      dragging = true;
      startX = e.touches ? e.touches[0].clientX : e.clientX;
      gridW = grid.getBoundingClientRect().width;
      startLeft = devGroup.getBoundingClientRect().width;
      document.addEventListener('mousemove', onVMove);
      document.addEventListener('mouseup', onVUp);
      document.addEventListener('touchmove', onVMove, { passive: false });
      document.addEventListener('touchend', onVUp);
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';
      e.preventDefault();
    }

    function onVMove(e) {
      if (!dragging) return;
      const x = e.touches ? e.touches[0].clientX : e.clientX;
      const delta = x - startX;
      const minLeft = 120;
      const maxLeft = gridW - gutterW - 120;
      let newLeft = Math.max(minLeft, Math.min(maxLeft, startLeft + delta));
      grid.style.gridTemplateColumns = `${Math.round(newLeft)}px ${gutterW}px 1fr`;
    }

    function onVUp() {
      if (!dragging) return;
      dragging = false;
      document.removeEventListener('mousemove', onVMove);
      document.removeEventListener('mouseup', onVUp);
      document.removeEventListener('touchmove', onVMove);
      document.removeEventListener('touchend', onVUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    }

    vGutter.addEventListener('mousedown', onVDown);
    vGutter.addEventListener('touchstart', onVDown, { passive: false });
  })();

  // Initialize horizontal gutter between tool lists (top) and inspector (bottom)
  (function initHorizontalDrawerGutter() {
    const content = drawer.querySelector('.drawer-content');
    const topEl = drawer.querySelector('.drawer-top');
    const hGutter = drawer.querySelector('#drawer-gutter-horz');
    const inspectorEl = drawer.querySelector('.drawer-inspector');
    if (!content || !topEl || !hGutter || !inspectorEl) return;

    let dragging = false;
    let startY = 0;
    let startTop = 0;
    let contentH = 0;

    function onHDown(e) {
      dragging = true;
      startY = e.touches ? e.touches[0].clientY : e.clientY;
      startTop = topEl.getBoundingClientRect().height;
      contentH = content.getBoundingClientRect().height;
      // Allow top panel to respect explicit height
      topEl.style.flex = '0 0 auto';
      inspectorEl.style.flex = '1 1 auto';
      document.addEventListener('mousemove', onHMove);
      document.addEventListener('mouseup', onHUp);
      document.addEventListener('touchmove', onHMove, { passive: false });
      document.addEventListener('touchend', onHUp);
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'ns-resize';
      e.preventDefault();
    }

    function onHMove(e) {
      if (!dragging) return;
      const y = e.touches ? e.touches[0].clientY : e.clientY;
      const delta = y - startY;
      const minTop = 80;      // minimum height for tools area
      const minBottom = 160;  // minimum height for inspector
      const gutterH = 8;
      let newTop = startTop + delta;
      newTop = Math.max(minTop, Math.min(contentH - minBottom - gutterH, newTop));
      topEl.style.height = `${Math.round(newTop)}px`;
    }

    function onHUp() {
      if (!dragging) return;
      dragging = false;
      document.removeEventListener('mousemove', onHMove);
      document.removeEventListener('mouseup', onHUp);
      document.removeEventListener('touchmove', onHMove);
      document.removeEventListener('touchend', onHUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    }

    hGutter.addEventListener('mousedown', onHDown);
    hGutter.addEventListener('touchstart', onHDown, { passive: false });
  })();
}

async function openToolsDrawer(ctxId, options = {}) {
  const callId = trackCall('openToolsDrawer', { ctxId });
  
  try {
    buildToolsDrawerIfNeeded();
    const drawer = document.getElementById('tools-drawer');
    if (!drawer) {
      enhancedLog('ERROR', 'DRAWER', 'openToolsDrawer: drawer element not found', { callId });
      return endCall(callId, false);
    }
    
    enhancedLog('INFO', 'DRAWER', 'Opening tools drawer', {
      callId,
      ctxId,
      currentCTX_ID: CTX_ID,
      currentPhase: CLIENT_PHASE
    });
    // Default height
    if (!drawer.style.height) {
      drawer.style.height = `${Math.round(window.innerHeight * 0.6)}px`;
    }
    drawer.classList.add('open');

    // If a context id was provided, make it the active selection for tools
    if (ctxId) {
      const prevCtx = CTX_ID;
      CTX_ID = String(ctxId);
      enhancedLog('INFO','PHASE','CTX_ID changed', { previous: prevCtx, next: CTX_ID, source: 'drawer' });
      updateContextUIIndicators();
    }

    // Load context details for header and sync CLIENT_PHASE so drawer shows correct tool set
    let summary = 'No Context Selected';
    let drawerPhase = (CLIENT_PHASE || '').toLowerCase();
    let ctxDetails = null;
    const overridePhase = (options.branchPhase || '').toLowerCase();
    const overrideBranchId = options.branchId || '';

    if (ctxId) {
      try {
        ctxDetails = await apiFetch(`/ctx/${ctxId}`);
        const detectedPhase = (extractPhaseFromObject(ctxDetails) || 'unknown').toLowerCase();
        const name = ctxDetails?.Name || 'MCP Context';

        // If opening from a branch card, prefer the branch's phase semantics in the drawer
        if (overridePhase && (overridePhase === 'implementation' || overridePhase === 'evaluation' || overridePhase === 'maintenance')) {
          summary = `${name} (ID: ${ctxId}) • Branch ${overrideBranchId || '—'} • Phase: ${overridePhase}`;
          drawerPhase = overridePhase;
          // Do NOT override global CLIENT_PHASE here; this is a drawer-scoped override
          window.__drawerPhaseOverride = overridePhase;
        } else {
          summary = `${name} (ID: ${ctxId}) • Phase: ${detectedPhase}`;
          // Sync global CLIENT_PHASE only when not overriding for branch context
          if (detectedPhase && detectedPhase !== (CLIENT_PHASE || '').toLowerCase()) {
            // Update status bar to reflect context baseline
            CLIENT_PHASE = detectedPhase;
            updateStatusBar();
          }
          drawerPhase = detectedPhase;
          window.__drawerPhaseOverride = '';
        }

        // DEBUG: Log phase detection for diagnostics
        console.log('DEBUG Bug01: openToolsDrawer phase detection', {
          ctxId: ctxId,
          rawContextDetails: ctxDetails,
          detectedPhase,
          overridePhase,
          previousCLIENT_PHASE: CLIENT_PHASE
        });
      } catch (e) {
        console.log('DEBUG Bug01: Error loading context details', e);
        summary = `MCP Context (ID: ${ctxId})`;
      }
    }
    const headerEl = document.getElementById('tools-drawer-summary');
    if (headerEl) headerEl.textContent = summary;

    // Establish context-scoped drawer session and load tools for this context
    // Deployment contexts must show ONLY the tools returned by the REST API for that context.
    if ((drawerPhase || '').toLowerCase() === 'deployment') {
      const restTools = await fetchContextToolsViaREST(ctxId);
      // Ensure no drawer-scoped SSE bleeds into deployment view
      try { if (drawerSession && drawerSession.reader) await drawerSession.reader.cancel(); } catch {}
      drawerSession = null;
      drawerTools = Array.isArray(restTools) ? restTools : [];
      drawerCompleteToolsLoaded = true;
      try { logMessage(`[Drawer] Deployment context ${ctxId}: using REST tool list (count=${drawerTools.length})`, 'info'); } catch {}
    } else {
      // Non-deployment (implementation/evaluation/maintenance): ALWAYS use Bearer/global session and dataset
      // Ensure global tools are loaded
      if (!discoveredTools || discoveredTools.length === 0) {
        try { discoverTools(); await new Promise(r => setTimeout(r, 800)); } catch {}
      }
      drawerSession = null; // Do not open Static sessions outside deployment
      drawerTools = Array.isArray(discoveredTools) ? [...discoveredTools] : [];
      drawerCompleteToolsLoaded = !!window.__completeToolsLoaded;
      try { logMessage(`[Drawer] ${drawerPhase} context ${ctxId}: using global (Bearer) tools (count=${drawerTools.length})`, 'info'); } catch {}

      // Fallback: if global complete set has no connection tools yet, merge REST /ctx/{ctx}/tool
      try {
        const connCount = (drawerTools || []).filter(t => !DEVELOPER_TOOL_NAMES.includes((t.name || t.Name))).length;
        if (connCount === 0 && ctxId) {
          const restTools = await fetchContextToolsViaREST(ctxId);
          if (Array.isArray(restTools) && restTools.length) {
            drawerTools = mergeToolLists(drawerTools || [], restTools);
            drawerCompleteToolsLoaded = true;
            try {
              logMessage(`[Drawer] ${drawerPhase} context ${ctxId}: merged REST tools fallback (now ${drawerTools.length} total)`, 'info');
            } catch {}
          }
        }
      } catch (e) {
        try { logMessage(`[Drawer] REST fallback merge failed: ${e.message}`, 'error'); } catch {}
      }
    }

    // Render tools lists (developer vs connection)
    renderToolsListsInDrawer();

    // Clear previous inspector content
    const insp = document.getElementById('drawer-inspector');
    if (insp) insp.innerHTML = `<div class="no-selection" style="color:#6c757d;font-size:12px;">Select a tool to view details</div>`;

    // After opening a context, schedule the same refresh cycle used after toggling a tool
    // to ensure ALL connection tools (including inactive) are shown.
    // Skip in deployment: we display ONLY the REST-provided tools for that deployed context.
    if ((drawerPhase || '').toLowerCase() !== 'deployment') {
      setTimeout(() => { try { callGetToolsForComplete(); } catch {} }, 500);
      setTimeout(async () => { try { await discoverToolsInDrawer(CLIENT_PHASE); renderToolsListsInDrawer(); } catch {} }, 500);
    }
  } catch (e) {
    showToast(`Failed to open drawer: ${e.message}`, 'error');
  }
}

function closeToolsDrawer() {
  const drawer = document.getElementById('tools-drawer');
  if (drawer) {
    drawer.classList.remove('open');
  }
  window.__drawerPhaseOverride = '';
  // Close any drawer-scoped SSE session and reset drawer tools
  try { 
    if (drawerSession) { 
      try { enhancedLog('INFO','DRAWER','drawer session closed', { ctxId: drawerSession.ctxId, sseUrl: drawerSession.sseUrl }); } catch {}
      if (drawerSession.reader) drawerSession.reader.cancel(); 
    } 
  } catch {}
  drawerSession = null;
  drawerTools = [];
  drawerCompleteToolsLoaded = false;
}

function renderToolsListsInDrawer() {
  const callId = trackCall('renderToolsListsInDrawer', {
    CLIENT_PHASE,
    CTX_ID,
    drawerToolsCount: (drawerTools || []).length,
    globalToolsCount: (discoveredTools || []).length,
    drawerCompleteLoaded: drawerCompleteToolsLoaded,
    globalCompleteLoaded: window.__completeToolsLoaded
  });
  
  const devEl = document.getElementById('drawer-dev-tools');
  const conEl = document.getElementById('drawer-conn-tools');
  if (!devEl || !conEl) {
    enhancedLog('ERROR', 'DRAWER', 'renderToolsListsInDrawer: missing elements', { callId });
    return endCall(callId, false);
  }

  const effectivePhase = (window.__drawerPhaseOverride || CLIENT_PHASE || '').toLowerCase();
  
  enhancedLog('DEBUG', 'DRAWER', 'renderToolsListsInDrawer: starting render', {
    callId,
    CLIENT_PHASE,
    phaseLower: effectivePhase,
    CTX_ID,
    drawerToolsCount: (drawerTools || []).length,
    globalToolsCount: (discoveredTools || []).length
  });
  
  // DEBUG: Log phase information for Bug 01
  console.log('DEBUG Bug01: renderToolsListsInDrawer called', {
    CLIENT_PHASE: CLIENT_PHASE,
    phaseLower: effectivePhase,
    CTX_ID: CTX_ID,
    timestamp: new Date().toISOString()
  });

  // Prefer the most complete dataset available for rendering drawer pills
  const globalAll = Array.isArray(discoveredTools) ? discoveredTools : [];
  const drawerAll = Array.isArray(drawerTools) ? drawerTools : [];
  let all = [];
  let sourceTag = 'fallback';

  // STRICT mode for deployment: use ONLY the drawer tools (populated via REST), no global merge
  if (effectivePhase === 'deployment') {
    all = drawerAll;
    sourceTag = 'deployment-strict';
  } else if (drawerCompleteToolsLoaded && drawerAll.length) {
    all = drawerAll;
    sourceTag = 'drawer-complete';
  } else if (window.__completeToolsLoaded && globalAll.length) {
    all = globalAll;
    sourceTag = 'global-complete';
  } else if (drawerAll.length && globalAll.length) {
    all = mergeToolLists(drawerAll, globalAll);
    sourceTag = 'merged-fallback';
  } else {
    all = drawerAll.length ? drawerAll : globalAll;
    sourceTag = drawerAll.length ? 'drawer-partial' : 'global-partial';
  }

  // Apply centralized phase policy: dev tools visibility depends on effective phase
  const developerTools = all
    .filter(t => {
      const n = t.name || t.Name;
      return isDevTool(n) && shouldShowDevTool(n, effectivePhase);
    })
    .sort((a,b) => (a.name||a.Name).localeCompare(b.name||b.Name));

  const allConnectionTools = all
    .filter(t => !isDevTool(t.name || t.Name))
    .sort((a,b) => (a.name||a.Name).localeCompare(b.name||b.Name));
  
  // DEBUG: Log detailed tool filtering for Bug 01
  console.log('DEBUG Bug01: Tool filtering details', {
    totalTools: all.length,
    allToolNames: all.map(t => t.name || t.Name),
    developerToolsFound: developerTools.length,
    developerToolNames: developerTools.map(t => t.name || t.Name),
    connectionToolsFound: allConnectionTools.length,
    connectionToolNames: allConnectionTools.map(t => t.name || t.Name),
    DEVELOPER_TOOL_NAMES: DEVELOPER_TOOL_NAMES,
    sourceTag: sourceTag,
    CLIENT_PHASE: CLIENT_PHASE
  });
  // Show ALL connection tools in Implementation, and in Deployment show EXACTLY the REST result set
  const phaseLower2 = effectivePhase;
  const isImplPhase = phaseLower2 === 'implementation';
  const connectionTools = isImplPhase
    ? allConnectionTools
    : (phaseLower2 === 'deployment' ? allConnectionTools : allConnectionTools.filter(t => t.Enabled !== false));
  try {
    logMessage(`Drawer tools render: phase=${CLIENT_PHASE} src=${sourceTag} connTools=${connectionTools.length}/${allConnectionTools.length} (all/enabled-or-exact)`, 'info');
  } catch {}

  const pill = (tool, kind) => {
    const name = tool.name || tool.Name;
    const desc = tool.description || tool.Description || name;
    const enabled = (tool.Enabled !== false);
    const nEsc = String(name).replace(/'/g, "\\'");
    const titleEsc = String(desc).replace(/"/g, '&quot;');
    const cls = `tool-pill ${kind} ${enabled ? 'enabled' : 'disabled'}`;
    const grp = kind === 'dev' ? 'dev' : 'conn';
    const ctxMenu = grp === 'conn' ? ` oncontextmenu="toggleDrawerToolEnabled(event,'${nEsc}')"` : '';
    return `<button class="${cls}" title="${titleEsc}" data-name="${nEsc}" draggable="true" ondragstart="onToolPillDragStart(event,'${grp}','${nEsc}')" onclick="showToolInDrawer('${nEsc}')"${ctxMenu}>${name}</button>`;
  };

  if (effectivePhase === 'deployment') {
    console.log('DEBUG Bug01: Hiding developer tools because CLIENT_PHASE is deployment');
    devEl.innerHTML = '<div class="no-tools" style="padding:6px 0;">Developer tools are hidden in deployment</div>';
  } else {
    console.log('DEBUG Bug01: Showing developer tools because CLIENT_PHASE is not deployment', {
      developerToolsCount: developerTools.length,
      developerToolNames: developerTools.map(t => t.name || t.Name),
      willShowNoTools: developerTools.length === 0
    });
    if (developerTools.length === 0) {
      console.log('DEBUG Bug01: No developer tools found - checking data sources', {
        globalDiscoveredTools: (discoveredTools || []).length,
        globalDevTools: (discoveredTools || []).filter(t => DEVELOPER_TOOL_NAMES.includes(t.name || t.Name)).length,
        drawerTools: (drawerTools || []).length,
        drawerDevTools: (drawerTools || []).filter(t => DEVELOPER_TOOL_NAMES.includes(t.name || t.Name)).length,
        completeToolsLoaded: window.__completeToolsLoaded,
        drawerCompleteToolsLoaded: drawerCompleteToolsLoaded
      });
    }
    devEl.innerHTML = developerTools.map(t => pill(t, 'dev')).join('') || '<div class="no-tools" style="padding:6px 0;">No developer tools</div>';
  }
  conEl.innerHTML = connectionTools.map(t => pill(t, 'conn')).join('') || '<div class="no-tools" style="padding:6px 0;">No connection tools</div>';
}

function showToolInDrawer(toolName) {
  // Prefer drawer complete dataset; fallback to global complete; else merge partials
  const globalAll = Array.isArray(discoveredTools) ? discoveredTools : [];
  const drawerAll = Array.isArray(drawerTools) ? drawerTools : [];
  let dataset = [];
  if (drawerCompleteToolsLoaded && drawerAll.length) {
    dataset = drawerAll;
  } else if (window.__completeToolsLoaded && globalAll.length) {
    dataset = globalAll;
  } else if (drawerAll.length && globalAll.length) {
    dataset = mergeToolLists(drawerAll, globalAll);
  } else {
    dataset = drawerAll.length ? drawerAll : globalAll;
  }

  const tool = dataset.find(t => (t.name === toolName || t.Name === toolName));
  const insp = document.getElementById('drawer-inspector');
  if (!insp) return;
  if (!tool) {
    insp.innerHTML = `<div class="result-error">Tool not found: ${toolName}</div>`;
    return;
  }
  // Reuse existing generator for consistent layout
  insp.innerHTML = generateToolForm({
    ...tool,
    name: tool.name || tool.Name,
    description: tool.description || tool.Description || ''
  });

  // Route form submissions in drawer to drawer session (Static) instead of global
  try {
    const form = insp.querySelector('#tool-form');
    if (form) {
      form.onsubmit = (ev) => executeToolInDrawer(ev, tool.name || tool.Name);
    }
  } catch {}

  // Highlight selected pill in either list
  try {
    const tname = tool.name || tool.Name || toolName;
    document.querySelectorAll('.tool-pill.selected').forEach(el => el.classList.remove('selected'));
    const selector = `.drawer-tools-list .tool-pill[data-name="${CSS.escape(tname)}"]`;
    const pill = document.querySelector(selector);
    if (pill) pill.classList.add('selected');
  } catch {}
}

/* Drawer DnD handlers for tool pills */
let drawerDrag = { toolName: '', from: '' };

function onToolPillDragStart(event, fromGroup, toolName) {
  drawerDrag = { toolName, from: fromGroup };
  try {
    event.dataTransfer.setData('text/plain', toolName);
    event.dataTransfer.effectAllowed = 'move';
  } catch {}
}

function onToolListDragOver(event) {
  event.preventDefault();
  const el = event.currentTarget;
  if (el && el.classList) el.classList.add('drag-over');
  try { event.dataTransfer.dropEffect = 'move'; } catch {}
}

function onToolListDragLeave(event) {
  const el = event.currentTarget;
  if (el && el.classList) el.classList.remove('drag-over');
}

function onToolListDrop(event, targetGroup) {
  event.preventDefault();
  const el = event.currentTarget;
  if (el && el.classList) el.classList.remove('drag-over');

  const name = drawerDrag.toolName || (event.dataTransfer && event.dataTransfer.getData('text/plain')) || '';
  if (!name) return;

  // Move pill element visually to the target list
  const pill = document.querySelector(`.drawer-tools-list .tool-pill[data-name="${CSS.escape(name)}"]`);
  if (pill && el) {
    el.appendChild(pill);
  }
  // Keep the selection highlight
  document.querySelectorAll('.tool-pill.selected').forEach(p => p.classList.remove('selected'));
  if (pill) pill.classList.add('selected');

  drawerDrag = { toolName: '', from: '' };
}

function onInspectorDragOver(event) {
  event.preventDefault();
  const el = event.currentTarget;
  if (el && el.classList) el.classList.add('drag-over');
  try { event.dataTransfer.dropEffect = 'copy'; } catch {}
}

function onInspectorDragLeave(event) {
  const el = event.currentTarget;
  if (el && el.classList) el.classList.remove('drag-over');
}

function onInspectorDrop(event) {
  event.preventDefault();
  const el = event.currentTarget;
  if (el && el.classList) el.classList.remove('drag-over');

  const name = drawerDrag.toolName || (event.dataTransfer && event.dataTransfer.getData('text/plain')) || '';
  if (name) {
    showToolInDrawer(name);
  }
  drawerDrag = { toolName: '', from: '' };
}

/* Toggle enable/disable for a connection tool via right-click on a pill */
async function toggleDrawerToolEnabled(event, toolName) {
  try { event.preventDefault(); event.stopPropagation(); } catch {}
  const name = String(toolName);

  // Prefer the drawer-scoped tool set (context-scoped), fall back to global discoveredTools
  let dataset = (Array.isArray(drawerTools) && drawerTools.length) ? drawerTools : (discoveredTools || []);
  let tool = dataset.find(t => (t.name === name || t.Name === name));

  if (tool && DEVELOPER_TOOL_NAMES.includes(tool.name || tool.Name)) {
    showToast('Developer tools cannot be toggled here', 'info', 1500);
    return;
  }

  // Ensure we have an ID; if missing, load the complete list in the drawer session first, then globally.
  // Always re-resolve the tool after merges (even if a partial tool was found before).
  if (!tool || !tool.ID) {
    try {
      // 1) Drawer-scoped complete list
      if (drawerSession && drawerSession.id) {
        try { console.debug('[Toggle] no ID -> fetching drawer complete list for', name); } catch {}
        const full = await callDrawerTool('get_connection_based_tools', {});
        const contentArr = full?.result?.content || [];
        const textItem = Array.isArray(contentArr) ? contentArr.find(x => x && x.type === 'text' && x.text) : null;
        if (textItem?.text) {
          const parsed = JSON.parse(textItem.text);
          if (Array.isArray(parsed)) {
            drawerTools = mergeToolLists(drawerTools || [], parsed);
          }
        }
      }

      // Re-resolve after drawer merge (prefer drawer dataset)
      {
        const drawerAll = Array.isArray(drawerTools) ? drawerTools : [];
        const globalAll = Array.isArray(discoveredTools) ? discoveredTools : [];
        const prefer = drawerAll.length ? drawerAll : globalAll;
        dataset = prefer;
        tool = dataset.find(t => (t.name === name || t.Name === name));
        try { console.debug('[Toggle] post-drawer-merge', { found: !!tool, hasId: !!(tool && tool.ID), drawerCount: drawerAll.length, globalCount: globalAll.length }); } catch {}
      }

      // 2) If still no ID, fetch global complete list
      if ((!tool || !tool.ID) && currentSessionId) {
        try { console.debug('[Toggle] still no ID -> fetching GLOBAL complete list for', name); } catch {}
        try {
          const url = `${MCP_SERVER.replace('/sse', '')}/messages?sessionId=${currentSessionId}`;
          console.debug('[Toggle] GLOBAL get_connection_based_tools', {
            url,
            sessionId: currentSessionId,
            auth: (getAuthHeader() || '').split(' ')[0],
            CTX_ID,
            phase: CLIENT_PHASE
          });
        } catch {}
        const res = await callToolAndWait('get_connection_based_tools', {});
        const arr = res?.result?.content || [];
        const txt = Array.isArray(arr) ? arr.find(x => x && x.type === 'text' && x.text) : null;
        if (txt?.text) {
          const parsed = JSON.parse(txt.text);
          if (Array.isArray(parsed)) {
            discoveredTools = mergeToolLists(discoveredTools || [], parsed);
          }
        }

        // Re-resolve after global merge (prefer drawer dataset with IDs, else global)
        const drawerAll = Array.isArray(drawerTools) ? drawerTools : [];
        const globalAll = Array.isArray(discoveredTools) ? discoveredTools : [];
        // If the drawer set has an entry with ID, prefer that, otherwise prefer whichever contains the tool with ID
        const drawerCandidate = drawerAll.find(t => (t.name === name || t.Name === name));
        const globalCandidate = globalAll.find(t => (t.name === name || t.Name === name));
        if (drawerCandidate && drawerCandidate.ID) {
          dataset = drawerAll;
          tool = drawerCandidate;
        } else if (globalCandidate && globalCandidate.ID) {
          dataset = globalAll;
          tool = globalCandidate;
        } else {
          // Fallback: merge and try once more
          const merged = drawerAll.length && globalAll.length ? mergeToolLists(drawerAll, globalAll) : (drawerAll.length ? drawerAll : globalAll);
          dataset = merged;
          tool = merged.find(t => (t.name === name || t.Name === name));
        }
        try { console.debug('[Toggle] post-global-merge', { found: !!tool, hasId: !!(tool && tool.ID) }); } catch {}
      }
    } catch (e) {
      try { console.debug('[Toggle] error while resolving ID', e); } catch {}
      // fall through to ID check
    }
  }

  if (!tool || !tool.ID) {
    showToast('Tool has no ID; cannot toggle', 'error', 2000);
    return;
  }

  const newEnabled = !(tool.Enabled !== false);

  // Update server using drawer session if available; otherwise use global session
  try {
    if (drawerSession && drawerSession.id) {
      await callDrawerTool('update_connection_based_tool', { ID: tool.ID, Enabled: newEnabled });
    } else {
      await callToolSilently('update_connection_based_tool', { ID: tool.ID, Enabled: newEnabled });
    }
  } catch (e) {
    showToast(`Toggle failed: ${e.message}`, 'error', 2000);
    return;
  }

  // Refresh the drawer-scoped tool list on successful update so UI reflects server state
  try {
    await discoverToolsInDrawer(CLIENT_PHASE);
    renderToolsListsInDrawer();
  } catch {}

  // Also schedule a global and drawer refresh after a short propagation delay
  setTimeout(() => { try { callGetToolsForComplete(); } catch {} }, 500);
  setTimeout(async () => { try { await discoverToolsInDrawer(CLIENT_PHASE); renderToolsListsInDrawer(); } catch {} }, 500);

  showToast(`${name} ${newEnabled ? 'enabled' : 'disabled'}`, 'success', 1200);
}

/* Drawer-scoped session helpers: context-specific SSE and tool calls */
/**
 * Ensure there is a context-scoped SSE session for the Tools Drawer.
 * - Uses Transports.SSE + StaticToken from the context details
 * - Opens a dedicated SSE to capture a drawer-specific sessionId
 * - All drawer tool lists and executions use this isolated session
 */
async function ensureDrawerSessionForContext(ctxDetails, ctxId) {
  // Only establish a Static (context-scoped) SSE in DEPLOYMENT phase per auth policy.
  const phaseLower = (extractPhaseFromObject(ctxDetails) || '').toLowerCase();
  if (phaseLower !== 'deployment') {
    drawerSession = null;
    return false;
  }
  const ssePath = (ctxDetails && (ctxDetails.Transports?.SSE || ctxDetails.transports?.sse)) || '';
  const token = (ctxDetails && (ctxDetails.StaticToken || ctxDetails.staticToken)) || '';
  if (!ssePath || !token) {
    // No context-scoped transport; fall back to global tools
    drawerSession = null;
    drawerTools = [];
    drawerCompleteToolsLoaded = false;
    return false;
  }

  const fullSseUrl = `${MCP_BASE()}${ssePath}`;
  const t0 = Date.now();
  // Reuse existing drawer session if it's already for this context/SSE
  if (drawerSession && drawerSession.ctxId === String(ctxId) && drawerSession.sseUrl === fullSseUrl) {
    return true;
  }

  // Close any existing session first
  await (async () => { try { if (drawerSession && drawerSession.reader) await drawerSession.reader.cancel(); } catch {} })();
  drawerSession = null;
  drawerTools = [];
  drawerCompleteToolsLoaded = false;

  // Open SSE for this context with Static token
  const resp = await fetch(fullSseUrl, {
    method: 'GET',
    headers: {
      'Accept': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Authorization': `Static ${token}`
    }
  });
  if (!resp.ok) {
    throw new Error(`Drawer SSE failed: HTTP ${resp.status}`);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  drawerSession = {
    ctxId: String(ctxId),
    id: null,
    reader,
    authHeader: { Authorization: `Static ${token}` },
    pending: new Map(),
    sseUrl: fullSseUrl
  };

  // Start background read loop to capture sessionId and resolve RPCs
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6);
          if (data.includes('/messages?sessionId=')) {
            const m = data.match(/\/messages\?sessionId=([^"\s]+)/);
            if (m && !drawerSession.id) {
              drawerSession.id = m[1].trim();
            }
            continue;
          }
          try {
            const json = JSON.parse(data);
            const rid = json && json.id;
            if (rid && drawerSession.pending.has(rid)) {
              const { resolve, reject } = drawerSession.pending.get(rid) || {};
              drawerSession.pending.delete(rid);
              if (json.error) reject && reject(json);
              else resolve && resolve(json);
            }
          } catch {
            // ignore non-JSON messages
          }
        }
      }
    } catch {
      // reader ended/errored; session will be closed by caller
    }
  })();

  // Wait briefly for sessionId
  const ok = await new Promise(resolve => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (drawerSession && drawerSession.id) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - start > 8000) {
        clearInterval(timer);
        resolve(false);
      }
    }, 50);
  });
  if (!ok) throw new Error('Drawer sessionId not received');
  try { enhancedLog('INFO','DRAWER','drawer session open', { ctxId: String(ctxId), msToSessionId: Date.now() - t0, sseUrl: fullSseUrl }); } catch {}
  return true;
}

function drawerMessagesUrl() {
  if (!drawerSession || !drawerSession.id) throw new Error('No drawer session');
  return `${MCP_BASE()}/messages?sessionId=${drawerSession.id}`;
}

function postDrawerRPC(request) {
  if (!drawerSession || !drawerSession.id) return Promise.reject(new Error('No drawer session'));
  return new Promise((resolve, reject) => {
    drawerSession.pending.set(request.id, { resolve, reject });
    fetch(drawerMessagesUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': drawerSession.authHeader.Authorization,
        'Accept': 'application/json'
      },
      body: JSON.stringify(request)
    })
    .then(res => res.text())
    .then(text => {
      if (text !== 'Accepted') {
        drawerSession.pending.delete(request.id);
        reject(new Error(`Unexpected response: ${text}`));
      }
    })
    .catch(err => {
      drawerSession.pending.delete(request.id);
      reject(err);
    });
  });
}

function callDrawerMethod(method, params = {}) {
  const id = Date.now() + Math.floor(Math.random() * 1000);
  const rpc = { jsonrpc: '2.0', id, method, params };
  return postDrawerRPC(rpc);
}

function callDrawerTool(toolName, args = {}) {
  const id = Date.now() + Math.floor(Math.random() * 1000);
  const rpc = { jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: args } };
  if (toolName === 'get_connection_based_tools') {
    try {
      console.debug('[Drawer] callDrawerTool get_connection_based_tools', {
        url: drawerMessagesUrl(),
        drawerCtxId: drawerSession?.ctxId,
        drawerSessionId: drawerSession?.id,
        auth: 'Static',
        args
      });
    } catch {
      // ignore logging errors
    }
  }
  return postDrawerRPC(rpc);
}

async function discoverToolsInDrawer(phase = '') {
  const p = (phase || '').toLowerCase();
  if (p && p !== 'deployment') { 
    // Only fetch via drawer session in deployment per auth policy
    return; 
  }
  if (!drawerSession || !drawerSession.id) {
    // No drawer session; keep existing drawerTools (e.g., REST-populated for deployment)
    return;
  }
  try {
    const listResp = await callDrawerMethod('tools/list', {});
    const tools = (listResp?.result?.tools) || [];
    drawerTools = tools;

    // Always load the complete connection tool list (incl. disabled) so disabled tools remain visible
    try {
      try {
        console.debug('[Drawer] requesting get_connection_based_tools', {
          url: drawerMessagesUrl(),
          drawerCtxId: drawerSession?.ctxId,
          drawerSessionId: drawerSession?.id,
          auth: 'Static'
        });
      } catch {}
      const full = await callDrawerTool('get_connection_based_tools', {});
      const contentArr = full?.result?.content || [];
      const textItem = Array.isArray(contentArr) ? contentArr.find(x => x && x.type === 'text' && x.text) : null;
      if (textItem && textItem.text) {
        const parsedTools = JSON.parse(textItem.text);
        if (Array.isArray(parsedTools)) {
          drawerTools = mergeToolLists(drawerTools, parsedTools);
          drawerCompleteToolsLoaded = true;
        }
      }
    } catch {
      // keep partial list
    }
  } catch {
    // ignore errors; drawerTools remains as-is
  }
}

// REST fallback to fetch tools for a context (e.g., deployment) using global REST API
async function fetchContextToolsViaREST(ctxId) {
  try {
    const payload = await apiFetch(`/ctx/${ctxId}/tool`);
    const raw = Array.isArray(payload) ? payload : (payload && payload.Data) || [];
    const arr = Array.isArray(raw) ? raw : [];
    const normalized = arr.map(t => {
      const id = t?.ID ?? t?.Id ?? t?.id ?? '';
      const name = t?.Name ?? t?.name ?? '';
      const desc = t?.Description ?? t?.description ?? '';
      const title = t?.Title ?? t?.title ?? name;
      const enabled = t?.Enabled !== false;
      return {
        ID: id || undefined,
        Name: name,
        name: name,
        Title: title,
        Description: desc,
        description: desc,
        Enabled: enabled,
        InputSchema: t?.InputSchema || t?.inputSchema || { type: 'object', properties: {}, additionalProperties: true },
        inputSchema: t?.InputSchema || t?.inputSchema || { type: 'object', properties: {}, additionalProperties: true }
      };
    });
    try { console.debug('[Drawer] REST tools fetched', { ctxId, count: normalized.length }); } catch {}
    return normalized;
  } catch (e) {
    try { logMessage(`[Drawer] Failed to fetch REST tools for ${ctxId}: ${e.message}`, 'error'); } catch {}
    return [];
  }
}

async function closeDrawerSession() {
  try { 
    if (drawerSession) { 
      try { enhancedLog('INFO','DRAWER','drawer session closed', { ctxId: drawerSession.ctxId, sseUrl: drawerSession.sseUrl }); } catch {}
      if (drawerSession.reader) await drawerSession.reader.cancel(); 
    } 
  } catch {}
  drawerSession = null;
  drawerTools = [];
  drawerCompleteToolsLoaded = false;
}

// Expose globally for interactions
window.openToolsDrawer = openToolsDrawer;
window.closeToolsDrawer = closeToolsDrawer;
window.showToolInDrawer = showToolInDrawer;
window.renderToolsListsInDrawer = renderToolsListsInDrawer;
window.onToolPillDragStart = onToolPillDragStart;
window.onToolListDragOver = onToolListDragOver;
window.onToolListDragLeave = onToolListDragLeave;
window.onToolListDrop = onToolListDrop;
window.onInspectorDragOver = onInspectorDragOver;
window.onInspectorDragLeave = onInspectorDragLeave;
window.onInspectorDrop = onInspectorDrop;
window.toggleDrawerToolEnabled = toggleDrawerToolEnabled;

/* -------------------- Right-side Activity Log Drawer -------------------- */
function buildLogDrawerIfNeeded() {
  if (document.getElementById('log-drawer')) return;

  const drawer = document.createElement('div');
  drawer.id = 'log-drawer';
  drawer.className = 'log-drawer';
  drawer.innerHTML = `
    <div class="log-drawer-handle" id="log-drawer-handle" title="Drag to resize"></div>
    <div class="log-drawer-header">
      <div class="log-drawer-title">Activity Log</div>
      <div class="log-drawer-actions">
        <select id="log-level-select" onchange="setLogLevel(this.value)" style="width:auto;font-size:11px;padding:4px 6px;margin-right:4px;" title="Log Level">
          <option value="DEBUG">Debug</option>
          <option value="INFO">Info</option>
          <option value="WARN">Warn</option>
          <option value="ERROR">Error</option>
        </select>
        <button class="secondary" style="width:auto;font-size:11px;padding:4px 8px;" onclick="analyzeCallPatterns()" title="Analyze Call Patterns">Analyze</button>
        <button class="secondary" style="width:auto;font-size:11px;padding:4px 8px;" onclick="exportLogs()" title="Export Debug Logs">Export</button>
        <button class="secondary" style="width:auto" onclick="clearLog()">Clear</button>
        <button class="secondary" style="width:auto" onclick="closeLogDrawer()">Close</button>
      </div>
    </div>
    <div class="log-drawer-content">
      <div id="messages" class="log-container"></div>
    </div>
  `;
  document.body.appendChild(drawer);

  // If a detached #messages exists (created before drawer), move its contents in
  try {
    const existing = document.querySelector('body > #messages');
    const target = drawer.querySelector('#messages');
    if (existing && target && existing !== target) {
      target.innerHTML = existing.innerHTML;
      existing.remove();
    }
  } catch {}

  // Initialize resizing (drag from left edge)
  const handle = drawer.querySelector('#log-drawer-handle');
  let isResizing = false;
  let startX = 0;
  let startWidth = 0;
  const minW = 280;

  function onMove(e) {
    if (!isResizing) return;
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const maxW = Math.round(window.innerWidth * 0.9);
    const newW = Math.max(minW, Math.min(maxW, startWidth + (startX - clientX)));
    drawer.style.width = `${newW}px`;
  }

  function onUp() {
    if (!isResizing) return;
    isResizing = false;
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.removeEventListener('touchmove', onMove);
    document.removeEventListener('touchend', onUp);
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  }

  function onDown(e) {
    isResizing = true;
    startX = e.touches ? e.touches[0].clientX : e.clientX;
    startWidth = drawer.getBoundingClientRect().width;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onUp);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    e.preventDefault();
  }

  handle.addEventListener('mousedown', onDown);
  handle.addEventListener('touchstart', onDown, { passive: false });
}

function openLogDrawer() {
  buildLogDrawerIfNeeded();
  const drawer = document.getElementById('log-drawer');
  if (!drawer) return;
  if (!drawer.style.width) drawer.style.width = '420px';
  drawer.classList.add('open');
}

function closeLogDrawer() {
  const drawer = document.getElementById('log-drawer');
  if (drawer) drawer.classList.remove('open');
}

function toggleLogDrawer() {
  const drawer = document.getElementById('log-drawer');
  if (drawer && drawer.classList.contains('open')) {
    closeLogDrawer();
  } else {
    openLogDrawer();
  }
}

// Expose globally
window.openLogDrawer = openLogDrawer;
window.closeLogDrawer = closeLogDrawer;
window.toggleLogDrawer = toggleLogDrawer;

function openAuthRoutingHarness() {
  const url = './tests/auth-routing-harness.html';
  try {
    window.open(url, '_blank', 'noopener');
  } catch (e) {
    // Fallback to same-tab navigation
    location.href = url;
  }
}
window.openAuthRoutingHarness = openAuthRoutingHarness;
