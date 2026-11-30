import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../../src/contracts';
import { getAdjudicator } from '../../../src/guard/adjudicator';
import { conflictCommentBody } from '../../../src/guard/comment';
import { guardJobFor, guardProjectAllowed } from '../../../src/guard/events';
import { similarity } from '../../../src/guard/precedents';

const pushed: unknown[] = [];
vi.mock('@forge/events', () => ({
  Queue: class {
    constructor(readonly opts: { key: string }) {}
    push = async (events: unknown) => {
      pushed.push(events);
      return { jobId: 'job-1' };
    };
  },
}));
const { enqueueGuard, guardQueue } = await import('../../../src/guard/queue');

const issue = (over: Record<string, unknown> = {}) => ({
  eventType: 'avi:jira:updated:issue',
  issue: { key: 'API-9', fields: { project: { key: 'API' } } },
  changelog: { items: [{ field: 'description', fieldId: 'description' }] },
  ...over,
});
const guarded = { ...DEFAULT_SETTINGS, guardProjects: ['API'] };

describe('guardJobFor', () => {
  it.each([
    [
      'created issue',
      issue({ eventType: 'avi:jira:created:issue', changelog: undefined }),
      { issueKey: 'API-9', reason: 'created' },
    ],
    ['description changed', issue(), { issueKey: 'API-9', reason: 'updated' }],
    [
      'summary changed',
      issue({ changelog: { items: [{ fieldId: 'summary' }] } }),
      { issueKey: 'API-9', reason: 'updated' },
    ],
    [
      'legacy field name only',
      issue({ changelog: { items: [{ field: 'summary' }] } }),
      { issueKey: 'API-9', reason: 'updated' },
    ],
  ])('%s → job', (_n, event, job) => {
    expect(guardJobFor(event, DEFAULT_SETTINGS)).toEqual({ job });
  });

  it.each([
    ['labels changed', issue({ changelog: { items: [{ fieldId: 'labels' }] } }), DEFAULT_SETTINGS, 'text-unchanged'],
    ['no changelog on update', issue({ changelog: undefined }), DEFAULT_SETTINGS, 'text-unchanged'],
    ['app-generated', issue({ selfGenerated: true }), DEFAULT_SETTINGS, 'app-generated'],
    ['project not guarded', issue(), { ...guarded, guardProjects: ['WEB'] }, 'project-not-guarded'],
    ['invalid event', { eventType: 'avi:jira:deleted:issue' }, DEFAULT_SETTINGS, 'invalid-event'],
  ])('%s → skip', (_n, event, settings, skip) => {
    expect(guardJobFor(event, settings)).toEqual({ skip });
  });

  it('leaves the allow-list to the consumer when the event has no project', () => {
    const e = issue({ issue: { key: 'API-9' } });
    expect(guardJobFor(e, { ...guarded, guardProjects: ['WEB'] })).toHaveProperty('job');
  });

  it('empty allow-list guards every project', () => {
    expect(guardProjectAllowed(DEFAULT_SETTINGS, 'ANY')).toBe(true);
    expect(guardProjectAllowed(guarded, 'API')).toBe(true);
    expect(guardProjectAllowed(guarded, null)).toBe(false);
  });
});

describe('enqueueGuard', () => {
  it('pushes a validated job serialised per work item', async () => {
    await enqueueGuard('API-9', 'recheck');
    expect((guardQueue as unknown as { opts: { key: string } }).opts.key).toBe('guard-queue');
    expect(pushed.at(-1)).toEqual([
      { body: { issueKey: 'API-9', reason: 'recheck' }, concurrency: { key: 'guard-API-9', limit: 1 } },
    ]);
    await expect(enqueueGuard('API-9', 'bogus' as never)).rejects.toThrow();
  });
});

describe('conflictCommentBody', () => {
  const base = {
    ref: 'DEC-4',
    decisionQuote: 'No new SOAP endpoints',
    ownerAccountId: 'acc-owner',
    url: 'https://x.test/p/1',
  };
  const paragraph = (doc: Record<string, unknown>) =>
    (doc as { content: [{ type: string; attrs: unknown; content: [{ content: Record<string, unknown>[] }] }] })
      .content[0];

  it('is a warning panel with the linked decision, quote and owner mention', () => {
    const panel = paragraph(conflictCommentBody(base));
    expect(panel).toMatchObject({ type: 'panel', attrs: { panelType: 'warning' } });
    const nodes = panel.content[0].content;
    expect(nodes).toContainEqual({ type: 'text', text: 'DEC-4', marks: [{ type: 'link', attrs: { href: base.url } }] });
    expect(nodes).toContainEqual({ type: 'mention', attrs: { id: 'acc-owner' } });
    expect(JSON.stringify(nodes)).toContain('No new SOAP endpoints');
  });

  it('works without owner or url and truncates long quotes', () => {
    const nodes = paragraph(
      conflictCommentBody({ ...base, ownerAccountId: null, url: '', decisionQuote: 'x'.repeat(500) }),
    ).content[0].content;
    expect(nodes.some((n) => n.type === 'mention')).toBe(false);
    expect(nodes[1]).toEqual({ type: 'text', text: 'DEC-4' });
    expect((nodes[2]!.text as string).length).toBeLessThan(320);
  });
});

it('getAdjudicator is deterministic mode until the LLM adjudicator is connected', () => {
  expect(getAdjudicator()).toBeNull();
});

it('similarity is a 0..1 set cosine', () => {
  expect(similarity('Kafka fan out', 'kafka FAN out')).toBe(1);
  expect(similarity('', 'x')).toBe(0);
  expect(similarity('kafka topic', 'rabbitmq queue')).toBe(0);
});
