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
} as const;
