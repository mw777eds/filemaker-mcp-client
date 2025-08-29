/**
 * Phase Policy Module
 * - Single source of truth for developer tool list and visibility rules per phase
 * - Use ES module imports: import { DEV_TOOLS, effectivePhase, isDevTool, shouldShowDevTool } from './policy/phasePolicy.js'
 */

export const DEV_TOOLS = [
  'add_connection',
  'create_static_token',
  'get_connection_based_tools',
  'get_connections',
  'get_context_details',
  'get_user_profile',
  'get_user_teams',
  'list_hubs',
  'preflight_connection',
  'refresh_connection',
  'remove_connection',
  'remove_static_token',
  'transition_context',
  'update_connection_based_tool',
  'update_context_team',
  'update_persona'
];

export function normalizePhase(p) {
  return (p || '').toString().toLowerCase();
}

export function effectivePhase(override, client) {
  const o = normalizePhase(override);
  const c = normalizePhase(client);
  return o || c || 'evaluation';
}

export function isDevTool(name) {
  return DEV_TOOLS.includes(String(name || ''));
}

export function isConnectionTool(name) {
  return !isDevTool(name);
}

export function devToolAllowlistForPhase(phase) {
  const p = normalizePhase(phase);
  if (p === 'implementation') return DEV_TOOLS.slice();
  if (p === 'evaluation') return ['transition_context'];
  // deployment and maintenance: no developer tools visible
  return [];
}

export function shouldShowDevTool(name, phase) {
  const allow = devToolAllowlistForPhase(phase);
  return allow.includes(String(name || ''));
}
