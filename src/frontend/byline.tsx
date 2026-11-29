import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Button,
  Heading,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import type { DecisionStatus, ResolverResult } from '../contracts';
import type { PageDecisions } from '../ui-api/types';
import { S } from './strings';

// Lozenge colour per status; the label (S.status) always carries an icon and text as well.
const statusAppearance = {
  ACCEPTED: 'success',
  PROPOSED: 'inprogress',
  SUPERSEDED: 'moved',
  DEPRECATED: 'default',
  REJECTED: 'removed',
} as const satisfies Record<DecisionStatus, string>;

type State = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; data: PageDecisions };

function Byline() {
  const ctx = useProductContext();
  const pageId: unknown = ctx?.extension?.content?.id;
  const [state, setState] = useState<State>({ kind: 'loading' });

  const load = () => {
    if (typeof pageId !== 'string') return;
    setState({ kind: 'loading' });
    invoke('getPageDecisions', { pageId }).then(
      (res) => {
        const r = res as ResolverResult<PageDecisions>;
        setState(r.ok ? { kind: 'ready', data: r.data } : { kind: 'error' });
      },
      () => setState({ kind: 'error' }),
    );
  };
  useEffect(load, [pageId]);

  if (state.kind === 'loading') return <Spinner label={S.bylineLoading} />;
  if (state.kind === 'error')
    return (
      <SectionMessage appearance="error">
        <Text>{S.bylineError}</Text>
        <Button onClick={load}>{S.retry}</Button>
      </SectionMessage>
    );
  const { visible, decisions } = state.data;
  if (!visible) return null;
  if (decisions.length === 0)
    return (
      <Stack space="space.100">
        <Heading size="xsmall">{S.bylineEmptyTitle}</Heading>
        <Text>{S.bylineEmptyHelp}</Text>
      </Stack>
    );
  return (
    <Stack space="space.200">
      <Heading size="xsmall">{S.bylineHeading(decisions.length)}</Heading>
      {decisions.map((d) => (
        <Stack key={d.ref} space="space.050">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Lozenge appearance={statusAppearance[d.status]}>{S.status[d.status]}</Lozenge>
            <Text weight="semibold">{`${d.ref} · ${d.title}`}</Text>
          </Inline>
          <Text>{d.excerpt}</Text>
          <Text>
            <Link href={d.link} openNewTab>
              {S.bylineOpen}
            </Link>
          </Text>
        </Stack>
      ))}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <Byline />
  </React.StrictMode>,
);
