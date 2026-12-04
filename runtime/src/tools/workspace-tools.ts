export const SESSION_MEMORY_TOOL_NAME = 'ltcook_conversation_history';
export const REPO_SEARCH_TIMEOUT_MS = 120_000;
export const REPO_SEARCH_TOOL_NAME = 'ltcook_repo_search';
export const REPO_LOCATE_TOOL_NAME = 'ltcook_repo_locate';
export const INSPECT_TOOL_NAME = 'ltcook_explore_file';

export function isInspectEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  return (environment.LTCOOK_INSPECT_ENABLED ?? 'true') === 'true';
}
export const WORKTREE_TOOL_NAME = 'ltcook_worktree';
export const WORKTREE_TOOL_DESCRIPTION =
  'For an unmanaged conversation, report the absolute path of a Git worktree you are using with operation="use" so Changes follows it. After successful removal, report that same path with operation="release". LTCook Core tracks managed Pass worktrees. If registration fails, check that Git lists the checkout in the conversation repository.';

export const REPOSITORY_TOOL_NAMES = [REPO_SEARCH_TOOL_NAME, REPO_LOCATE_TOOL_NAME] as const;

export function isRepositoryTool(name: unknown): name is (typeof REPOSITORY_TOOL_NAMES)[number] {
  return name === REPO_SEARCH_TOOL_NAME || name === REPO_LOCATE_TOOL_NAME;
}

/** Keep scripts on the managed repository tools and their per-call grants. */
export function managedCodeModeTool(name: string): boolean {
  return isRepositoryTool(name) || name === INSPECT_TOOL_NAME || name === 'ltcook_ried';
}
