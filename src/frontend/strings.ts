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
  aiUsage: (calls: number, tokens: number) => `AI usage today: ${calls} calls, ${tokens} tokens.`,
  aiCheck: 'Check AI connection',
  aiChecking: 'Checking AI…',
  aiOk: (model: string) => `AI connected (${model}) and returned valid JSON.`,
  aiBadJson: (model: string) => `AI connected (${model}) but the reply was not valid JSON.`,
} as const;
