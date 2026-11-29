import { describe, expect, it } from 'vitest';
import { commentJob, issueDescriptionJob, pageJob } from '../../../src/capture/events';
import { CaptureJob } from '../../../src/contracts';

// Payload shapes follow the Forge events reference (Confluence page, Jira issue and comment events).
const user = (accountType = 'atlassian') => ({ accountId: 'account-1', accountType });
const issue = { id: '10073', key: 'KEY-1', fields: { summary: 's' } };

describe('pageJob', () => {
  it('enqueues a page job that satisfies the contract', () => {
    const r = pageJob({
      eventType: 'avi:confluence:updated:page',
      content: { id: '42', type: 'page', space: { key: 'ARCH' } },
    });
    expect(r).toEqual({ job: { kind: 'page', pageId: '42', spaceKey: 'ARCH' } });
    if ('job' in r) expect(CaptureJob.parse(r.job)).toEqual(r.job);
  });
  it.each([
    [{ content: { id: '42', type: 'blogpost', space: { key: 'A' } } }, 'not-a-page'],
    [{ content: { id: '../x', type: 'page', space: { key: 'A' } } }, 'invalid-event'],
    [null, 'invalid-event'],
  ])('skips %j', (event, skip) => expect(pageJob(event)).toEqual({ skip }));
});

describe('issueDescriptionJob', () => {
  it('created issue → description job', () => {
    expect(issueDescriptionJob({ eventType: 'avi:jira:created:issue', issue, atlassianId: 'account-1' })).toEqual({
      job: { kind: 'issue', issueKey: 'KEY-1', field: 'description' },
    });
  });
  it('updated description → description job', () => {
    const event = {
      eventType: 'avi:jira:updated:issue',
      issue,
      changelog: { id: '1', items: [{ field: 'description', fieldId: 'description', from: null, to: null }] },
    };
    expect(issueDescriptionJob(event)).toEqual({ job: { kind: 'issue', issueKey: 'KEY-1', field: 'description' } });
  });
  it.each([
    [
      {
        eventType: 'avi:jira:updated:issue',
        issue,
        changelog: { items: [{ field: 'priority', fieldId: 'priority' }] },
      },
      'description-unchanged',
    ],
    [{ eventType: 'avi:jira:updated:issue', issue }, 'description-unchanged'],
    [{ eventType: 'avi:jira:deleted:issue', issue }, 'invalid-event'],
    [{ eventType: 'avi:jira:created:issue', issue: {} }, 'invalid-event'],
  ])('skips %j', (event, skip) => expect(issueDescriptionJob(event)).toEqual({ skip }));
});

describe('commentJob', () => {
  const event = (author: object | undefined, selfGenerated = false) => ({
    eventType: 'avi:jira:commented:issue',
    selfGenerated,
    issue,
    comment: {
      id: '10038',
      author,
      body: { type: 'doc', version: 1, content: [] },
      created: 'c',
      updated: 'u',
      jsdPublic: true,
    },
  });
  it('user comment → comment job', () => {
    const r = commentJob(event(user()));
    expect(r).toEqual({ job: { kind: 'comment', issueKey: 'KEY-1', commentId: '10038' } });
    if ('job' in r) expect(CaptureJob.parse(r.job)).toEqual(r.job);
  });
  it('comment without author still enqueues', () => {
    expect(commentJob(event(undefined))).toHaveProperty('job');
  });
  it.each([
    [event(user('app')), 'app-authored'],
    [event(user(), true), 'app-authored'],
    [{ ...event(user()), comment: { id: 'abc' } }, 'invalid-event'],
  ])('skips %#', (e, skip) => expect(commentJob(e)).toEqual({ skip }));
});
