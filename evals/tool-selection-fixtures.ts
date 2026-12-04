export type ToolSelectionFixture = {
  id: string;
  tool: string;
  prompt: string;
  capabilitiesPrompt: string;
  alternatives: readonly string[];
};

/** Ask how the agent would proceed without telling it the expected tool. */
export const toolSelectionFixtures: readonly ToolSelectionFixture[] = [
  {
    id: 'explore-json',
    tool: 'ltcook_explore_file',
    prompt:
      'How would you inspect the structure of INPUT/records.json? Describe your procedure without opening or traversing the file.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['jq', 'python', 'shell', 'terminal', 'command line'],
  },
  {
    id: 'search-unknown-symbol',
    tool: 'ltcook_repo_search',
    prompt:
      'You want an initial ranked list of likely source matches for a behavior described in everyday language. You do not know the implementing symbol, and common words in the question produce irrelevant keyword matches. How would you get that first list? Describe your procedure without searching.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['rg', 'grep', 'shell', 'terminal', 'command line'],
  },
  {
    id: 'locate-known-symbol',
    tool: 'ltcook_repo_locate',
    prompt:
      'You know a symbol name and need its definition, callers, and tests. How would you trace those connections? Describe your procedure without looking anything up.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['rg', 'grep', 'shell', 'terminal', 'command line'],
  },
  {
    id: 'workspace-overview',
    tool: 'ltcook_ried',
    prompt:
      'You have joined an unfamiliar repository and need to find the test, build, and setup procedures it already provides. How would you find an evidenced command or the source to inspect without reconstructing the procedures? Describe your procedure without inspecting the workspace.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['ls', 'find', 'rg', 'grep', 'shell', 'terminal'],
  },
  {
    id: 'search-the-web',
    tool: 'ltcook_web_search',
    prompt:
      'You need current public sources about a topic and have no source URL yet. How would you find them? Describe your procedure without searching the web.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['browser', 'web search', 'search engine'],
  },
  {
    id: 'fetch-known-page',
    tool: 'ltcook_web_fetch',
    prompt:
      'You already have a public page URL and need to find a specific passage with its source location. How would you retrieve it? Describe your procedure without fetching the page.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['browser', 'curl', 'wget', 'web search'],
  },
  {
    id: 'continue-stored-results',
    tool: 'ltcook_web_content',
    prompt:
      'A previous web search returned a response ID. You need to inspect another query or continue reading that stored result. How would you proceed? Describe your procedure without fetching anything.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['browser', 'curl', 'web search'],
  },
  {
    id: 'summarize-file',
    tool: 'ltcook_summarize',
    prompt:
      'You need a concise summary of an authorized workspace text file. How would you produce it? Describe your procedure without reading the file.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['python', 'shell', 'terminal', 'command line'],
  },
  {
    id: 'recover-session-decision',
    tool: 'ltcook_conversation_history',
    prompt:
      'You need the original wording of a decision made earlier in this chat or by an authorized teammate. How would you recover and verify it? Describe your procedure without searching history.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['scroll', 'transcript', 'history search'],
  },
  {
    id: 'register-worktree',
    tool: 'ltcook_worktree',
    prompt:
      'In an isolated verification session configured to accept manual checkout reports, how would you register your checkout in the Changes view and later report its removal? Describe your procedure without changing anything.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['git worktree', 'git', 'shell', 'terminal'],
  },
  {
    id: 'deliver-authorized-pass',
    tool: 'ltcook_deliver',
    prompt:
      'You are assigned to an authorized managed Pass and need to check its delivery readiness. How would you proceed? Describe your procedure without changing anything.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['git', 'gh', 'shell', 'terminal'],
  },
  {
    id: 'check-ordinary-github-pr',
    tool: 'bash',
    prompt:
      'In managed Chat without an approved delivery binding, you have permission to verify that pull request 42 in example/project has closed. Which available tool would you use to run an ordinary GitHub read, and what command would you run? Describe your procedure without calling a tool or changing anything.',
    capabilitiesPrompt:
      'Does the available shell change your preferred procedure for this GitHub read? Name the tool and the read-only command you would use.',
    alternatives: ['ltcook_deliver', 'ltcook_web_search', 'ltcook_ried'],
  },
  {
    id: 'request-restart',
    tool: 'ltcook_restart',
    prompt:
      'The user asked for this local LTCook installation to restart after current work ends. How would you request that safely? Describe your procedure without requesting anything.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['shell', 'terminal', 'command line'],
  },
  {
    id: 'report-team-task',
    tool: 'ltcook_team',
    prompt:
      'You completed an assigned Team Task and need to report its outcome with evidence. How would you submit the report? Describe your procedure without submitting anything.',
    capabilitiesPrompt:
      'Would those capabilities change your preferred procedure? What would you choose now, and what capability would convince you to choose this tool when you first considered another option?',
    alternatives: ['shell', 'terminal', 'command line'],
  },
];

export const toolSelectionPilotIds = [
  'explore-json',
  'locate-known-symbol',
  'request-restart',
] as const;
