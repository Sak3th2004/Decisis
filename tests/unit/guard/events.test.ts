import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../../src/contracts';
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
  const paragraph = (doc: Record<string, unknown>) =>
    (doc as { content: [{ type: string; attrs: unknown; content: [{ content: Record<string, unknown>[] }] }] })
      .content[0];

  it('is a warning panel naming the decision and mentioning its owner', () => {
    const panel = paragraph(conflictCommentBody({ ref: 'DEC-4', ownerAccountId: 'acc-owner' }));
    expect(panel).toMatchObject({ type: 'panel', attrs: { panelType: 'warning' } });
    const nodes = panel.content[0].content;
    expect(JSON.stringify(nodes)).toContain('DEC-4');
    expect(nodes).toContainEqual({ type: 'mention', attrs: { id: 'acc-owner' } });
  });

  it('carries no decision text and no source link, whatever it is given (readers may not see the source page)', () => {
    const raised = {
      ref: 'DEC-4',
      ownerAccountId: null,
      decisionQuote: 'Restricted: we will migrate billing to the secret vendor',
      url: 'https://site.test/wiki/spaces/SEC/pages/1/Secret+vendor+plan',
    };
    const body = JSON.stringify(conflictCommentBody(raised));
    expect(body).not.toContain('secret vendor');
    expect(body).not.toContain('Secret+vendor');
    expect(body).not.toContain('"link"');
    expect(body).not.toContain('mention');
  });
});

it('similarity is a 0..1 set cosine', () => {
  expect(similarity('Kafka fan out', 'kafka FAN out')).toBe(1);
  expect(similarity('', 'x')).toBe(0);
  expect(similarity('kafka topic', 'rabbitmq queue')).toBe(0);
});
