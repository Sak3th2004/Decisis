import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  ErrorMessage,
  Form,
  Heading,
  HelperMessage,
  Inline,
  Label,
  Link,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
  User,
  useProductContext,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import type { ResolutionAction, ResolverResult } from '../contracts';
import type { GuardItem, IssueGuard, RecordedDecision } from '../ui-api/types';
import { S, describeApplies } from './strings';

const POLL_MS = 5_000;
const POLL_WINDOW_MS = 120_000;
const MIN_NOTE = 10;
const MIN_STATEMENT = 10;

const card = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.medium',
  padding: 'space.150',
});
const quote = xcss({
  backgroundColor: 'color.background.neutral',
  borderRadius: 'radius.medium',
  padding: 'space.100',
  flexGrow: 1,
  width: '45%',
  minWidth: '200px',
});

async function call<T>(name: string, payload: object): Promise<ResolverResult<T>> {
  try {
    return (await invoke(name, payload as Record<string, unknown>)) as ResolverResult<T>;
  } catch {
    return { ok: false, error: { code: 'NETWORK', message: S.actionError } };
  }
}

// Detects when a recheck produced something new, so polling can stop early.
const fingerprint = (g: IssueGuard) =>
  [...g.conflicts, ...g.resolved, ...g.related].map((i) => `${i.id}:${i.state}`).join('|') + String(g.checking);

const inputValue = (e: unknown) => String((e as { target?: { value?: unknown } })?.target?.value ?? '');

type Notice = { text: string; link?: string };
type Dialog = { kind: 'ack' | 'dismiss'; item: GuardItem } | { kind: 'record'; supersede?: GuardItem } | null;
type Load =
  { kind: 'loading' } | { kind: 'error'; code: string; message: string } | { kind: 'ready'; data: IssueGuard };

function Quote({ label, text }: { label: string; text: string }) {
  return (
    <Box xcss={quote}>
      <Stack space="space.050">
        <Text size="small" color="color.text.subtle">
          {label}
        </Text>
        <Text as="em">{text ? `“${text}”` : S.noQuote}</Text>
      </Stack>
    </Box>
  );
}

function ConflictCard({ item, onAction }: { item: GuardItem; onAction: (d: Dialog) => void }) {
  const d = item.decision;
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={item.verified ? 'removed' : 'moved'} isBold={item.verified}>
            {item.verified ? S.verifiedConflict : S.unverifiedConflict}
          </Lozenge>
          <Text weight="semibold">{`${d.ref} · ${d.title}`}</Text>
        </Inline>
        <Inline space="space.100" shouldWrap>
          <Quote label={S.workItemSays} text={item.workItemQuote} />
          <Quote label={S.decisionSays(d.ref)} text={item.decisionQuote} />
        </Inline>
        {item.explanation ? <Text>{item.explanation}</Text> : null}
        {item.applies ? <Text color="color.text.subtle">{describeApplies(item.applies)}</Text> : null}
        <Inline space="space.200" alignBlock="center" shouldWrap>
          {d.ownerAccountId ? (
            <Inline space="space.050" alignBlock="center">
              <Text color="color.text.subtle">{`${S.owner}:`}</Text>
              <User accountId={d.ownerAccountId} />
            </Inline>
          ) : (
            <Text color="color.text.subtle">{S.noOwner}</Text>
          )}
          <Text color="color.text.subtle">{S.confidence(item.confidence)}</Text>
          <Link href={d.link} openNewTab>
            {S.openDecision}
          </Link>
        </Inline>
        {item.precedents.length > 0 ? (
          <Stack space="space.075">
            <Heading as="h4" size="xxsmall">
              {S.precedentHeading}
            </Heading>
            {item.precedents.map((p) => (
              <Inline key={`${p.issueKey}-${p.at}`} space="space.050" alignBlock="center" shouldWrap>
                <Text weight="semibold">{p.issueKey}</Text>
                <Text>{`“${p.note}”`}</Text>
                {p.by ? (
                  <Inline space="space.050" alignBlock="center">
                    <Text color="color.text.subtle">{S.precedentBy}</Text>
                    <User accountId={p.by} />
                  </Inline>
                ) : null}
                <Text color="color.text.subtle">{new Date(p.at).toLocaleDateString()}</Text>
              </Inline>
            ))}
          </Stack>
        ) : null}
        {item.state === 'SUPERSEDING' ? (
          <Text color="color.text.subtle">{item.resolutionNote ?? S.successorProposed}</Text>
        ) : (
          <ButtonGroup label={`${d.ref} actions`}>
            <Button appearance="primary" onClick={() => onAction({ kind: 'ack', item })}>
              {S.acknowledge}
            </Button>
            <Button onClick={() => onAction({ kind: 'record', supersede: item })}>{S.supersede}</Button>
            <Button appearance="subtle" onClick={() => onAction({ kind: 'dismiss', item })}>
              {S.dismiss}
            </Button>
          </ButtonGroup>
        )}
      </Stack>
    </Box>
  );
}

/** Acknowledge (justification ≥ 10 chars, becomes precedent) or Dismiss (optional reason). */
function ResolveModal({
  dialog,
  onClose,
  onDone,
}: {
  dialog: { kind: 'ack' | 'dismiss'; item: GuardItem };
  onClose: () => void;
  onDone: (n: Notice) => void;
}) {
  const ack = dialog.kind === 'ack';
  const ref = dialog.item.decision.ref;
  const [note, setNote] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const tooShort = ack && note.trim().length < MIN_NOTE;

  const submit = async () => {
    setTouched(true);
    if (tooShort || busy) return;
    setBusy(true);
    setFailure(null);
    const action: ResolutionAction = ack ? 'ACK' : 'DISMISS';
    const r = await call<{ state: string }>('resolveConflict', {
      conflictId: dialog.item.id,
      action,
      note: note.trim(),
    });
    setBusy(false);
    if (!r.ok) return setFailure(r.error.message || S.actionError);
    onDone({ text: ack ? S.ackDone(ref) : S.dismissDone, link: dialog.item.decision.link });
  };

  return (
    <Modal onClose={onClose}>
      <Form onSubmit={submit}>
        <ModalHeader>
          <ModalTitle>{ack ? S.ackTitle(ref) : S.dismissTitle(ref)}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          <Stack space="space.150">
            <Text>{ack ? S.ackHelp : S.dismissHelp}</Text>
            <Stack space="space.050">
              <Label labelFor="resolve-note">{ack ? S.ackLabel : S.dismissLabel}</Label>
              <TextArea
                id="resolve-note"
                name="note"
                value={note}
                maxLength={2000}
                isRequired={ack}
                isInvalid={touched && tooShort}
                onChange={(e) => setNote(inputValue(e))}
                onBlur={() => setTouched(true)}
              />
              {touched && tooShort ? <ErrorMessage>{S.ackTooShort}</ErrorMessage> : null}
            </Stack>
            {failure ? (
              <SectionMessage appearance="error">
                <Text>{failure}</Text>
              </SectionMessage>
            ) : null}
          </Stack>
        </ModalBody>
        <ModalFooter>
          <Button appearance="subtle" onClick={onClose}>
            {S.cancel}
          </Button>
          <Button appearance={ack ? 'primary' : 'warning'} type="submit" isDisabled={busy}>
            {busy ? S.saving : ack ? S.ackSubmit : S.dismissSubmit}
          </Button>
        </ModalFooter>
      </Form>
    </Modal>
  );
}

/** Record a decision; with `supersede`, prefilled from the conflicting decision and marks the conflict SUPERSEDING. */
function RecordModal({
  issueKey,
  supersede,
  onClose,
  onDone,
}: {
  issueKey: string;
  supersede?: GuardItem;
  onClose: () => void;
  onDone: (n: Notice) => void;
}) {
  const original = supersede?.decision.statement ?? '';
  const [statement, setStatement] = useState(original);
  const [rationale, setRationale] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Notice | null>(null);
  const trimmed = statement.trim();
  const problem =
    trimmed.length < MIN_STATEMENT
      ? S.statementTooShort
      : supersede && trimmed === original.trim()
        ? S.supersedeUnchanged
        : null;

  const submit = async () => {
    setTouched(true);
    if (problem || busy) return;
    setBusy(true);
    setFailure(null);
    const r = await call<RecordedDecision>('recordDecision', {
      statement: trimmed,
      ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
      issueKey,
    });
    if (!r.ok) {
      setBusy(false);
      return setFailure({ text: r.error.message || S.actionError });
    }
    const { ref, link, created, enriched } = r.data;
    if (!created) {
      setBusy(false);
      return setFailure({ text: S.recordDuplicate(ref), link });
    }
    if (supersede) {
      const s = await call('resolveConflict', {
        conflictId: supersede.id,
        action: 'SUPERSEDE',
        note: S.supersedeNote(ref),
      });
      if (!s.ok) {
        setBusy(false);
        return setFailure({ text: `${S.recordDone(ref)} ${s.error.message || S.actionError}`, link });
      }
    }
    setBusy(false);
    const done = supersede ? S.supersedeDone(ref) : S.recordDone(ref);
    onDone({ text: enriched ? done : `${done} ${S.recordEnrichPending}`, link });
  };

  return (
    <Modal onClose={onClose} width="medium">
      <Form onSubmit={submit}>
        <ModalHeader>
          <ModalTitle>{supersede ? S.supersedeTitle(supersede.decision.ref) : S.recordTitle}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          <Stack space="space.150">
            <Text>{supersede ? S.supersedeHelp : S.recordHelp}</Text>
            <Stack space="space.050">
              <Label labelFor="record-statement">{S.statementLabel}</Label>
              <TextArea
                id="record-statement"
                name="statement"
                value={statement}
                maxLength={2000}
                isRequired
                isInvalid={touched && !!problem}
                onChange={(e) => setStatement(inputValue(e))}
                onBlur={() => setTouched(true)}
              />
              {touched && problem ? (
                <ErrorMessage>{problem}</ErrorMessage>
              ) : (
                <HelperMessage>{S.statementHelp}</HelperMessage>
              )}
            </Stack>
            <Stack space="space.050">
              <Label labelFor="record-rationale">{S.rationaleLabel}</Label>
              <TextArea
                id="record-rationale"
                name="rationale"
                value={rationale}
                maxLength={2000}
                onChange={(e) => setRationale(inputValue(e))}
              />
              <HelperMessage>{S.rationaleHelp}</HelperMessage>
            </Stack>
            {failure ? (
              <SectionMessage appearance="error">
                <Text>{failure.text}</Text>
                {failure.link ? (
                  <Link href={failure.link} openNewTab>
                    {S.openInRegister}
                  </Link>
                ) : null}
              </SectionMessage>
            ) : null}
          </Stack>
        </ModalBody>
        <ModalFooter>
          <Button appearance="subtle" onClick={onClose}>
            {S.cancel}
          </Button>
          <Button appearance="primary" type="submit" isDisabled={busy}>
            {busy ? S.saving : S.recordSubmit}
          </Button>
        </ModalFooter>
      </Form>
    </Modal>
  );
}

function Panel() {
  const ctx = useProductContext();
  const issueKey: unknown = ctx?.extension?.issue?.key;
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [pollUntil, setPollUntil] = useState(0);
  const [showRelated, setShowRelated] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const last = useRef('');

  const fetchGuard = useCallback(
    async (quiet: boolean) => {
      if (typeof issueKey !== 'string') return;
      if (!quiet) setLoad({ kind: 'loading' });
      const r = await call<IssueGuard>('getIssueGuard', { issueKey });
      if (!r.ok) {
        // a failed background poll keeps the results already on screen
        if (!quiet) setLoad({ kind: 'error', code: r.error.code, message: r.error.message || S.guardError });
        return;
      }
      const fp = fingerprint(r.data);
      if (quiet && fp !== last.current) setPollUntil(0);
      last.current = fp;
      setLoad({ kind: 'ready', data: r.data });
    },
    [issueKey],
  );
  useEffect(() => {
    void fetchGuard(false);
  }, [fetchGuard]);

  // Poll while the guard runs (server says "checking") or for up to two minutes after a recheck.
  useEffect(() => {
    if (load.kind !== 'ready' || !(load.data.checking || pollUntil > Date.now())) return;
    const t = setTimeout(() => void fetchGuard(true), POLL_MS);
    return () => clearTimeout(t);
  }, [load, pollUntil, fetchGuard]);

  const recheck = async () => {
    if (typeof issueKey !== 'string') return;
    setNotice(null);
    const r = await call('recheckIssue', { issueKey });
    if (!r.ok) return setNotice({ text: r.error.message || S.recheckError });
    setPollUntil(Date.now() + POLL_WINDOW_MS);
  };
  const done = (n: Notice) => {
    setDialog(null);
    setNotice(n);
    void fetchGuard(true);
  };

  if (typeof issueKey !== 'string' || load.kind === 'loading') return <Spinner label={S.guardLoading} />;

  const footer = (
    <Inline space="space.100" shouldWrap>
      {load.kind === 'ready' ? (
        <Button onClick={() => void recheck()} isDisabled={pollUntil > Date.now()}>
          {S.recheck}
        </Button>
      ) : null}
      <Button onClick={() => setDialog({ kind: 'record' })}>{S.recordDecision}</Button>
    </Inline>
  );
  const dialogs = (
    <ModalTransition>
      {dialog?.kind === 'record' ? (
        <RecordModal issueKey={issueKey} supersede={dialog.supersede} onClose={() => setDialog(null)} onDone={done} />
      ) : null}
      {dialog && dialog.kind !== 'record' ? (
        <ResolveModal dialog={dialog} onClose={() => setDialog(null)} onDone={done} />
      ) : null}
    </ModalTransition>
  );
  const noticeView = notice ? (
    <SectionMessage appearance="success">
      <Text>{notice.text}</Text>
      {notice.link ? (
        <Link href={notice.link} openNewTab>
          {S.openInRegister}
        </Link>
      ) : null}
    </SectionMessage>
  ) : null;

  if (load.kind === 'error') {
    const notReady = load.code === 'GUARD_NOT_READY';
    return (
      <Stack space="space.150">
        {noticeView}
        <SectionMessage appearance={notReady ? 'information' : 'error'}>
          <Text>{load.message}</Text>
          {notReady ? null : <Button onClick={() => void fetchGuard(false)}>{S.retry}</Button>}
        </SectionMessage>
        {footer}
        {dialogs}
      </Stack>
    );
  }

  const { conflicts, resolved, related, checking, aiLimited } = load.data;
  const rechecking = pollUntil > Date.now();
  return (
    <Stack space="space.200">
      {noticeView}
      {aiLimited ? (
        <SectionMessage appearance="warning">
          <Text>{S.guardAiLimited}</Text>
        </SectionMessage>
      ) : null}
      {checking || rechecking ? (
        <Inline space="space.100" alignBlock="center">
          <Spinner size="small" label={checking ? S.guardChecking : S.guardRechecking} />
          <Text color="color.text.subtle">{checking ? S.guardChecking : S.guardRechecking}</Text>
        </Inline>
      ) : null}

      {conflicts.length > 0 ? (
        <Stack space="space.150">
          <Heading as="h3" size="xsmall">
            {S.conflictHeading(conflicts.length)}
          </Heading>
          {conflicts.map((c) => (
            <ConflictCard key={c.id} item={c} onAction={setDialog} />
          ))}
        </Stack>
      ) : checking ? null : (
        <Stack space="space.050">
          <Text weight="semibold">{`✓ ${S.guardClear}`}</Text>
          {related.length > 0 ? <Text color="color.text.subtle">{S.guardRelatedCount(related.length)}</Text> : null}
        </Stack>
      )}

      {resolved.length > 0 ? (
        <Stack space="space.075">
          <Heading as="h4" size="xxsmall">
            {S.resolvedHeading}
          </Heading>
          {resolved.map((r) => (
            <Inline key={r.id} space="space.050" alignBlock="center" shouldWrap>
              <Lozenge>{S.stateLabel[r.state]}</Lozenge>
              <Link href={r.decision.link} openNewTab>
                {r.decision.ref}
              </Link>
              {r.resolutionNote ? <Text>{`“${r.resolutionNote}”`}</Text> : null}
              {r.resolvedBy ? <User accountId={r.resolvedBy} /> : null}
            </Inline>
          ))}
        </Stack>
      ) : null}

      {related.length > 0 ? (
        <Stack space="space.100">
          <Button appearance="subtle" onClick={() => setShowRelated(!showRelated)}>
            {showRelated ? S.hideRelated : S.showRelated(related.length)}
          </Button>
          {showRelated
            ? related.map((r) => (
                <Stack key={r.id} space="space.025">
                  <Inline space="space.100" alignBlock="center" shouldWrap>
                    <Lozenge appearance="default">{S.related}</Lozenge>
                    <Link href={r.decision.link} openNewTab>
                      {`${r.decision.ref} · ${r.decision.title}`}
                    </Link>
                  </Inline>
                  {r.explanation ? <Text color="color.text.subtle">{r.explanation}</Text> : null}
                </Stack>
              ))
            : null}
        </Stack>
      ) : null}

      {footer}
      {dialogs}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <Panel />
  </React.StrictMode>,
);
