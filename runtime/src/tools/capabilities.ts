import { isWebTool } from './web.js';
import { DELIVER_TOOL_NAME } from './deliver.js';
import {
  INSPECT_TOOL_NAME,
  isRepositoryTool,
  SESSION_MEMORY_TOOL_NAME,
  WORKTREE_TOOL_NAME,
} from './workspace-tools.js';

const investigationTools = new Set([
  'read',
  INSPECT_TOOL_NAME,
  'grep',
  'find',
  'ls',
  'web_search',
  'fetch_content',
  'get_search_content',
  'code_search',
  'code_fetch',
  'web_enable',
  'ltcook_ried',
]);

export function isManagedDiscoveryTool(name: unknown): name is string {
  return isRepositoryTool(name) || isWebTool(name);
}

export function allowsRestrictedTool(name: string): boolean {
  // > The coordination tool enforces authority at the command level.
  return (
    name === 'ltcook_team' ||
    investigationTools.has(name) ||
    isManagedDiscoveryTool(name) ||
    name === SESSION_MEMORY_TOOL_NAME
  );
}

export function nativeToolAllowed(readOnly: boolean, name: string): boolean {
  return !readOnly || allowsRestrictedTool(name);
}

export function isManagedWorkspaceTool(name: unknown): name is string {
  return (
    isManagedDiscoveryTool(name) ||
    name === DELIVER_TOOL_NAME ||
    name === SESSION_MEMORY_TOOL_NAME ||
    name === WORKTREE_TOOL_NAME
  );
}

/** Pi exposes its own workflow tools alongside the managed workspace routes. */
export function isManagedPiTool(name: string): boolean {
  return (
    name === 'ltcook_team' ||
    name === 'ltcook_original_tool_output' ||
    name === 'ltcook_ried' ||
    name === INSPECT_TOOL_NAME ||
    (name !== WORKTREE_TOOL_NAME && isManagedWorkspaceTool(name))
  );
}
