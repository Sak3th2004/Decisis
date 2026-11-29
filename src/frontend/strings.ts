const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const S = {
  appName: 'Precedent',
  notReady: 'Precedent is installed. Decisions will appear here once capture is enabled.',
  twgTitle: 'Teamwork Graph',
  twgChecking: 'Checking Teamwork Graph access…',
  twgOk: (n: number) => `Connected. You belong to ${n} team${n === 1 ? '' : 's'}.`,
  twgNoTeams:
    'Connected, but no teams were returned for you. Create a team in Atlassian Teams and add yourself, or check that the app scopes were approved.',
  twgPartial: 'Some Teamwork Graph data could not be read.',
  twgFailed: 'Teamwork Graph could not be reached. Owner and team details will be limited.',
  diagTitle: 'Diagnostics',
  dbChecking: 'Checking database…',
  dbReady: (applied: number, total: number) => `Database ready (${applied}/${total} migrations applied).`,
  dbPending: (applied: number, total: number) =>
    `Database setup in progress (${applied}/${total} migrations applied). This finishes within an hour of install.`,
  dbFailed: 'Could not read the database status.',
  aiUsage: (calls: number, tokens: number) =>
    `AI usage today: ${plural(calls, 'call', 'calls')}, ${plural(tokens, 'token', 'tokens')}.`,
  aiSpend: (spentUsd: string, capUsd: string) => `AI spend on this site: $${spentUsd} of the $${capUsd} cap.`,
  aiCapReached: 'AI spend cap reached: Precedent now works in deterministic mode (results are marked unverified).',
  aiCheck: 'Check AI connection',
  aiChecking: 'Checking AI…',
  aiOk: (model: string) => `AI connected (${model}) and returned valid JSON.`,
  aiBadJson: (model: string) => `AI connected (${model}) but the reply was not valid JSON.`,

  // Confluence byline
  bylineTitle: (n: number) => `${plural(n, 'decision', 'decisions')} captured`,
  bylineLoading: 'Loading decisions…',
  bylineHeading: (n: number) => `${plural(n, 'decision', 'decisions')} captured on this page`,
  bylineEmptyTitle: 'No decisions captured on this page yet',
  bylineEmptyHelp:
    'Add a decision with the /decision command (or use a DACI page) and Precedent records it in the Decision Register within a minute.',
  bylineOpen: 'Open in Decision Register',
  bylineError: 'Could not load the decisions on this page.',
  retry: 'Try again',

  // statuses: icon + text, never colour alone
  status: {
    ACCEPTED: '✓ Binding',
    PROPOSED: '◌ Proposed',
    SUPERSEDED: '↗ Superseded',
    DEPRECATED: '⊘ Deprecated',
    REJECTED: '✕ Rejected',
  },

  // Decision Register (Custom UI)
  registerTitle: 'Decision Register',
  registerIntro: 'Every decision your team has recorded in Confluence and Jira, newest activity first.',
  searchLabel: 'Search decisions',
  searchPlaceholder: 'Search by topic, keyword or decision id',
  statusFilterLabel: 'Status',
  allStatuses: 'All statuses',
  colDecision: 'Decision',
  colStatus: 'Status',
  colOwner: 'Owner',
  colDecided: 'Decided',
  colSources: 'Source',
  noOwner: 'No owner',
  unknownOwner: 'Owner hidden',
  notDated: 'Not dated',
  loading: 'Loading decisions…',
  loadMore: 'Load more',
  loadingMore: 'Loading more…',
  countShown: (n: number) => `Showing ${plural(n, 'decision', 'decisions')}`,
  listError: 'Could not load decisions. Check your connection and try again.',
  noMatchesTitle: 'No decisions match',
  noMatchesHelp: 'Try other words, a different status, or clear the search.',
  clearSearch: 'Clear search',
  emptyTitle: 'No decisions recorded yet',
  emptyHelp: 'Precedent captures decisions automatically from:',
  emptyHow: [
    'Confluence: type /decision on a page and write the decision in the decision item.',
    'Confluence: create a page from the DACI template, fill in the outcome and set the status to Decided.',
    'Jira: start a comment with "DECISION:" followed by the decision.',
  ],
  emptyAfter: 'New decisions appear here within a minute of saving.',
  sourceLabel: {
    CONFLUENCE_DECISION_ITEM: 'Confluence decision',
    CONFLUENCE_DACI: 'DACI page',
    JIRA_COMMENT: 'Jira comment',
    JIRA_DESCRIPTION: 'Jira description',
    MANUAL: 'Recorded manually',
    ROVO_PROPOSAL: 'Rovo proposal',
  },
  openSourceHint: '(opens in a new tab)',
} as const;
