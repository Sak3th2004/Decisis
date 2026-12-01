import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Button,
  ErrorMessage,
  Heading,
  HelperMessage,
  Inline,
  Label,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Select,
  Stack,
  Text,
  Textfield,
  Toggle,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import type { Settings } from '../contracts';
import { buildChecklist, spendLevel, type CheckState } from '../ui-api/checklist';
import { PURGE_CONFIRM_WORD, type PurgeStatus } from '../ui-api/purge';
import type { FieldErrors, SettingsForm } from '../ui-api/adminSettings';
import { S } from './strings';

type Failure = { ok: false; error?: { message: string } };
type Ok<T> = { ok: true; data: T };
type TwgStatus = Ok<{ teams: string[]; complete: boolean; notes: string[] }> | Failure;
type Diagnostics =
  | Ok<{
      db: { applied: number; total: number };
      usage: { calls: number; inputTokens: number; outputTokens: number } | null;
      spend: { spentMicros: number; capMicros: number; exhausted: boolean } | null;
    }>
  | Failure;
type AiCheck = Ok<{ model: string; json: boolean }> | Failure;
type SettingsData = { settings: Settings; developerCapUsd: number; effectiveCapUsd: number };
type SaveResult = { saved: boolean; errors: FieldErrors } & Partial<SettingsData>;
type Backfill = { processed: number; enqueued: number; done: boolean } | null;

const inputValue = (e: unknown) => String((e as { target?: { value?: unknown } })?.target?.value ?? '');

function call<T>(name: string, payload?: Record<string, unknown>): Promise<T | Failure> {
  return invoke(name, payload).then(
    (r) => r as T,
    () => ({ ok: false }) as Failure,
  );
}

const usd = (micros: number) => (micros / 1_000_000).toFixed(micros < 10_000 ? 4 : 2);

function TeamworkGraphCheck({ onResult }: { onResult: (ok: boolean) => void }) {
  const [status, setStatus] = useState<TwgStatus | null>(null);
  useEffect(
    () =>
      void call<TwgStatus>('getTeamworkGraphStatus').then((r) => {
        setStatus(r);
        onResult(r.ok);
      }),
    [],
  );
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

function SpendBanner({ spend }: { spend: { spentMicros: number; capMicros: number } }) {
  const level = spendLevel(spend.spentMicros, spend.capMicros);
  const text = { ok: S.spendOk, warn: S.spendWarn, full: S.spendFull }[level](
    usd(spend.spentMicros),
    usd(spend.capMicros),
  );
  const appearance = { ok: 'information', warn: 'warning', full: 'error' } as const;
  return (
    <SectionMessage appearance={appearance[level]}>
      <Text>{text}</Text>
    </SectionMessage>
  );
}

function DiagnosticsPanel({ ai, setAi }: { ai: AiCheck | 'running' | null; setAi: (a: AiCheck | 'running') => void }) {
  const [diag, setDiag] = useState<Diagnostics | null>(null);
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
        </SectionMessage>
      )}
      {diag?.ok && diag.data.spend && <SpendBanner spend={diag.data.spend} />}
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

function SetupChecklist({ ai, twg }: { ai: CheckState; twg: CheckState }) {
  const [setup, setSetup] = useState<{ confluence: boolean; decisions: number | null } | null>(null);
  useEffect(
    () =>
      void call<Ok<{ confluence: boolean; decisions: number | null }>>('getSetupStatus').then((r) =>
        setSetup(r.ok ? r.data : { confluence: false, decisions: null }),
      ),
    [],
  );
  const items = buildChecklist({
    confluence: setup ? setup.confluence : null,
    decisions: setup ? setup.decisions : null,
    ai,
    twg,
  });
  const copy = {
    confluence: [S.setupConfluence, S.setupConfluenceFix],
    decisions: [S.setupDecisions, S.setupDecisionsFix],
    ai: [S.setupAi, S.setupAiFix],
    twg: [S.setupTwg, S.setupTwgFix],
  } as const;
  return (
    <Stack space="space.100">
      {items.map((i) => (
        <Stack key={i.id} space="space.025">
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance={i.ok === null ? 'default' : i.ok ? 'success' : 'removed'}>
              {i.ok === null ? S.setupChecking : i.ok ? S.okMark : S.todoMark}
            </Lozenge>
            <Text>{copy[i.id][0]}</Text>
          </Inline>
          {i.ok === false && <HelperMessage>{copy[i.id][1]}</HelperMessage>}
        </Stack>
      ))}
      <Text>{S.setupRovo}</Text>
      <HelperMessage>{S.setupRovoHelp}</HelperMessage>
      <Text>{S.setupMcp}</Text>
      <HelperMessage>{S.setupMcpHelp}</HelperMessage>
      <Text>{S.setupGate}</Text>
      <HelperMessage>{S.setupGateHelp}</HelperMessage>
    </Stack>
  );
}

function Field(props: {
  id: string;
  label: string;
  value: string;
  help: string;
  error?: string;
  onChange: (v: string) => void;
}) {
  return (
    <Stack space="space.050">
      <Label labelFor={props.id}>{props.label}</Label>
      <Textfield
        id={props.id}
        value={props.value}
        isInvalid={!!props.error}
        onChange={(e) => props.onChange(inputValue(e))}
      />
      {props.error ? <ErrorMessage>{props.error}</ErrorMessage> : <HelperMessage>{props.help}</HelperMessage>}
    </Stack>
  );
}

function SettingsEditor() {
  const [data, setData] = useState<SettingsData | 'failed' | null>(null);
  const [form, setForm] = useState<SettingsForm | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [msg, setMsg] = useState<'saved' | 'failed' | 'saving' | null>(null);
  const apply = (d: SettingsData) => {
    setData(d);
    setForm({
      captureSpaces: d.settings.captureSpaces.join(', '),
      guardProjects: d.settings.guardProjects.join(', '),
      postComments: d.settings.postComments,
      budgetTokensPerDay: String(d.settings.budgetTokensPerDay),
      aiSpendCapUsd: d.settings.aiSpendCapUsd === undefined ? '' : String(d.settings.aiSpendCapUsd),
    });
  };
  useEffect(
    () => void call<Ok<SettingsData>>('getAdminSettings').then((r) => (r.ok ? apply(r.data) : setData('failed'))),
    [],
  );
  if (data === 'failed')
    return (
      <SectionMessage appearance="error">
        <Text>{S.settingsLoadFailed}</Text>
      </SectionMessage>
    );
  if (!data || !form) return <Text>{S.setupChecking}</Text>;
  const set = (patch: Partial<SettingsForm>) => {
    setForm({ ...form, ...patch });
    setMsg(null);
  };
  const save = () => {
    setMsg('saving');
    void call<Ok<SaveResult>>('saveAdminSettings', form).then((r) => {
      if (!r.ok) return setMsg('failed');
      setErrors(r.data.errors);
      if (r.data.saved && r.data.settings) {
        apply({
          settings: r.data.settings,
          developerCapUsd: r.data.developerCapUsd ?? data.developerCapUsd,
          effectiveCapUsd: r.data.effectiveCapUsd ?? data.effectiveCapUsd,
        });
        setMsg('saved');
      } else setMsg(null);
    });
  };
  const dev = String(data.developerCapUsd);
  return (
    <Stack space="space.150">
      <Field
        id="set-spaces"
        label={S.captureSpacesLabel}
        value={form.captureSpaces}
        help={S.captureSpacesHelp}
        error={errors.captureSpaces ? S.errKey(errors.captureSpaces) : undefined}
        onChange={(v) => set({ captureSpaces: v })}
      />
      <Field
        id="set-projects"
        label={S.guardProjectsLabel}
        value={form.guardProjects}
        help={S.guardProjectsHelp}
        error={errors.guardProjects ? S.errKey(errors.guardProjects) : undefined}
        onChange={(v) => set({ guardProjects: v })}
      />
      <Stack space="space.050">
        <Inline space="space.100" alignBlock="center">
          <Toggle
            id="set-comments"
            isChecked={form.postComments}
            onChange={() => set({ postComments: !form.postComments })}
          />
          <Label labelFor="set-comments">{S.postCommentsLabel}</Label>
        </Inline>
        <HelperMessage>{S.postCommentsHelp}</HelperMessage>
      </Stack>
      <Field
        id="set-budget"
        label={S.budgetLabel}
        value={form.budgetTokensPerDay}
        help={S.budgetHelp}
        error={errors.budgetTokensPerDay ? S.errBudget : undefined}
        onChange={(v) => set({ budgetTokensPerDay: v })}
      />
      <Field
        id="set-cap"
        label={S.capLabel}
        value={form.aiSpendCapUsd}
        help={S.capHelp(dev, String(data.effectiveCapUsd))}
        error={errors.aiSpendCapUsd ? S.errCap(dev) : undefined}
        onChange={(v) => set({ aiSpendCapUsd: v })}
      />
      <Inline space="space.100" alignBlock="center">
        <Button appearance="primary" onClick={save} isDisabled={msg === 'saving'}>
          {msg === 'saving' ? S.savingSettings : S.saveSettings}
        </Button>
        {msg === 'saved' && <Text>{S.settingsSaved}</Text>}
        {msg === 'failed' && <Text>{S.settingsSaveFailed}</Text>}
      </Inline>
    </Stack>
  );
}

function ImportHistory() {
  const [target, setTarget] = useState<'space' | 'project'>('space');
  const [key, setKey] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [run, setRun] = useState<{ target: string; key: string } | null>(null);
  const [status, setStatus] = useState<Backfill>(null);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  // Poll every 3 s while running; stops when done, on failure or on unmount.
  useEffect(() => {
    if (!run || !status || status.done) return;
    const t = setTimeout(() => {
      void call<Ok<Backfill>>('getAdminBackfillStatus', run).then((r) => {
        if (alive.current && r.ok && r.data) setStatus(r.data);
      });
    }, 3000);
    return () => clearTimeout(t);
  }, [run, status]);
  const start = () => {
    setErr(null);
    void call<Ok<Backfill>>('startAdminBackfill', { target, key }).then((r) => {
      if (!alive.current) return;
      if (!r.ok) return setErr(r.error?.message ?? S.importRefused);
      setRun({ target, key: key.trim().toUpperCase() });
      setStatus(r.data);
    });
  };
  return (
    <Stack space="space.100">
      <Text>{S.importHelp}</Text>
      <Label labelFor="imp-target">{S.importTargetLabel}</Label>
      <Select
        inputId="imp-target"
        options={[
          { label: S.importSpace, value: 'space' },
          { label: S.importProject, value: 'project' },
        ]}
        defaultValue={{ label: S.importSpace, value: 'space' }}
        onChange={(o: { value: 'space' | 'project' }) => setTarget(o.value)}
      />
      <Label labelFor="imp-key">{S.importKeyLabel}</Label>
      <Textfield id="imp-key" value={key} isInvalid={!!err} onChange={(e) => setKey(inputValue(e))} />
      {err && <ErrorMessage>{err}</ErrorMessage>}
      <Inline space="space.100" alignBlock="center">
        <Button onClick={start} isDisabled={!key.trim()}>
          {S.importStart}
        </Button>
        {status && (
          <Text>
            {status.done ? S.importDone(status.processed, status.enqueued) : S.importRunning(status.processed)}
          </Text>
        )}
      </Inline>
    </Stack>
  );
}

function DangerZone() {
  const [open, setOpen] = useState(false);
  const [word, setWord] = useState('');
  const [status, setStatus] = useState<PurgeStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  const refresh = () =>
    call<Ok<PurgeStatus | null>>('getPurgeStatus').then((r) => {
      if (alive.current && r.ok) setStatus(r.data);
    });
  useEffect(() => void refresh(), []);
  useEffect(() => {
    if (status?.state !== 'running') return;
    const t = setTimeout(() => void refresh(), 3000);
    return () => clearTimeout(t);
  }, [status]);
  const confirm = () => {
    setFailed(false);
    void call<Ok<PurgeStatus>>('startPurge', { confirm: word }).then((r) => {
      if (!alive.current) return;
      if (r.ok) setStatus(r.data);
      else setFailed(true);
      setOpen(false);
      setWord('');
    });
  };
  return (
    <Stack space="space.100">
      <Text>{S.dangerHelp}</Text>
      <Inline>
        <Button appearance="danger" onClick={() => setOpen(true)} isDisabled={status?.state === 'running'}>
          {S.dangerButton}
        </Button>
      </Inline>
      {failed && (
        <SectionMessage appearance="error">
          <Text>{S.purgeFailed}</Text>
        </SectionMessage>
      )}
      {status && (
        <SectionMessage appearance={status.state === 'done' ? 'success' : 'information'}>
          <Text>{status.state === 'done' ? S.purgeDone(status.deleted) : S.purgeRunning(status.deleted)}</Text>
        </SectionMessage>
      )}
      <ModalTransition>
        {open && (
          <Modal onClose={() => setOpen(false)}>
            <ModalHeader>
              <ModalTitle>{S.dangerModalTitle}</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>{S.dangerModalHelp}</Text>
                <Label labelFor="purge-word">{S.dangerLabel}</Label>
                <Textfield id="purge-word" value={word} onChange={(e) => setWord(inputValue(e))} />
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setOpen(false)}>
                {S.dangerCancel}
              </Button>
              <Button appearance="danger" isDisabled={word !== PURGE_CONFIRM_WORD} onClick={confirm}>
                {S.dangerConfirm}
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
}

function Admin() {
  const [ai, setAi] = useState<AiCheck | 'running' | null>(null);
  const [twg, setTwg] = useState<boolean | null>(null);
  const aiState: CheckState = ai && ai !== 'running' ? ai.ok && ai.data.json : null;
  return (
    <Stack space="space.200">
      <Heading size="small">{S.setupTitle}</Heading>
      <SetupChecklist ai={aiState} twg={twg} />
      <Heading size="small">{S.settingsTitle}</Heading>
      <SettingsEditor />
      <Heading size="small">{S.importTitle}</Heading>
      <ImportHistory />
      <Heading size="small">{S.twgTitle}</Heading>
      <TeamworkGraphCheck onResult={setTwg} />
      <Heading size="small">{S.diagTitle}</Heading>
      <DiagnosticsPanel ai={ai} setAi={setAi} />
      <Heading size="small">{S.dangerTitle}</Heading>
      <DangerZone />
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <Admin />
  </React.StrictMode>,
);
