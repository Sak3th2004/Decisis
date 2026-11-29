import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Heading, SectionMessage, Stack, Text } from '@forge/react';
import { invoke } from '@forge/bridge';
import { S } from './strings';

type TwgStatus = { ok: true; data: { teams: string[]; complete: boolean; notes: string[] } } | { ok: false };

function TeamworkGraphCheck() {
  const [status, setStatus] = useState<TwgStatus | null>(null);
  useEffect(() => {
    invoke<TwgStatus>('getTeamworkGraphStatus')
      .then((r) => setStatus(r as TwgStatus))
      .catch(() => setStatus({ ok: false }));
  }, []);

  if (!status) return <Text>{S.twgChecking}</Text>;
  if (!status.ok)
    return (
      <SectionMessage appearance="error">
        <Text>{S.twgFailed}</Text>
      </SectionMessage>
    );
  const { teams, complete } = status.data;
  return (
    <SectionMessage appearance={teams.length > 0 ? 'success' : 'warning'}>
      <Text>{teams.length > 0 ? S.twgOk(teams.length) : S.twgNoTeams}</Text>
      {teams.length > 0 && <Text>{teams.join(', ')}</Text>}
      {!complete && <Text>{S.twgPartial}</Text>}
    </SectionMessage>
  );
}

function Admin() {
  return (
    <Stack space="space.200">
      <Heading size="medium">{S.appName}</Heading>
      <Heading size="small">{S.twgTitle}</Heading>
      <TeamworkGraphCheck />
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <Admin />
  </React.StrictMode>,
);
