import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Button, Heading, SectionMessage, Stack, Text } from '@forge/react';
import { invoke } from '@forge/bridge';
import { S } from './strings';

type Failure = { ok: false; error?: { message: string } };
type TwgStatus = { ok: true; data: { teams: string[]; complete: boolean; notes: string[] } } | Failure;
type Diagnostics =
  | {
      ok: true;
      data: {
        db: { applied: number; total: number };
        usage: { calls: number; inputTokens: number; outputTokens: number } | null;
        spend: { spentMicros: number; capMicros: number; exhausted: boolean } | null;
      };
    }
  | Failure;
type AiCheck = { ok: true; data: { model: string; json: boolean } } | Failure;

function call<T>(name: string): Promise<T | Failure> {
  return invoke(name).then(
    (r) => r as T,
    () => ({ ok: false }) as Failure,
  );
}

const usd = (micros: number) => (micros / 1_000_000).toFixed(micros < 10_000 ? 4 : 2);

function TeamworkGraphCheck() {
  const [status, setStatus] = useState<TwgStatus | null>(null);
  useEffect(() => void call<TwgStatus>('getTeamworkGraphStatus').then(setStatus), []);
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

function DiagnosticsPanel() {
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const [ai, setAi] = useState<AiCheck | 'running' | null>(null);
  useEffect(() => void call<Diagnostics>('getDiagnostics').then(setDiag), [ai]);

  const runAi = () => {
    setAi('running');
    void call<AiCheck>('runAiCheck').then(setAi);
  };

  return (
    <Stack space="space.100">
      {!diag && <Text>{S.dbChecking}</Text>}
      {diag && !diag.ok && (
        <SectionMessage appearance="error">
          <Text>{S.dbFailed}</Text>
        </SectionMessage>
      )}
      {diag?.ok && (
        <SectionMessage appearance={diag.data.db.applied === diag.data.db.total ? 'success' : 'information'}>
          <Text>
            {diag.data.db.applied === diag.data.db.total
              ? S.dbReady(diag.data.db.applied, diag.data.db.total)
              : S.dbPending(diag.data.db.applied, diag.data.db.total)}
          </Text>
          {diag.data.usage && (
            <Text>{S.aiUsage(diag.data.usage.calls, diag.data.usage.inputTokens + diag.data.usage.outputTokens)}</Text>
          )}
          {diag.data.spend && (
            <Text>{S.aiSpend(usd(diag.data.spend.spentMicros), usd(diag.data.spend.capMicros))}</Text>
          )}
          {diag.data.spend?.exhausted && <Text>{S.aiCapReached}</Text>}
        </SectionMessage>
      )}
      <Button onClick={runAi} isDisabled={ai === 'running'}>
        {ai === 'running' ? S.aiChecking : S.aiCheck}
      </Button>
      {ai && ai !== 'running' && (
        <SectionMessage appearance={ai.ok ? (ai.data.json ? 'success' : 'warning') : 'error'}>
          <Text>
            {ai.ok
              ? ai.data.json
                ? S.aiOk(ai.data.model)
                : S.aiBadJson(ai.data.model)
              : (ai.error?.message ?? S.dbFailed)}
          </Text>
        </SectionMessage>
      )}
    </Stack>
  );
}

function Admin() {
  return (
    <Stack space="space.200">
      <Heading size="small">{S.twgTitle}</Heading>
      <TeamworkGraphCheck />
      <Heading size="small">{S.diagTitle}</Heading>
      <DiagnosticsPanel />
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <Admin />
  </React.StrictMode>,
);
