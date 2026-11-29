// Pure product-event → CaptureJob mapping used by the triggers. Zod-validated, fail closed. No Forge imports.
import { z } from 'zod';
import type { CaptureJob } from '../contracts';

const User = z.object({ accountId: z.string(), accountType: z.string().optional() });

const PageEvent = z.object({
  content: z.object({ id: z.string().regex(/^\d+$/), type: z.string(), space: z.object({ key: z.string() }) }),
});

const IssueEvent = z.object({
  eventType: z.enum(['avi:jira:created:issue', 'avi:jira:updated:issue']),
  issue: z.object({ key: z.string().min(1) }),
  changelog: z
    .object({ items: z.array(z.object({ field: z.string().optional(), fieldId: z.string().optional() })) })
    .optional(),
});

const CommentEvent = z.object({
  issue: z.object({ key: z.string().min(1) }),
  comment: z.object({ id: z.string().regex(/^\d+$/), author: User.optional() }),
  selfGenerated: z.boolean().optional(),
});

export type Mapped = { job: CaptureJob } | { skip: string };

export function pageJob(event: unknown): Mapped {
  const e = PageEvent.safeParse(event);
  if (!e.success) return { skip: 'invalid-event' };
  if (e.data.content.type !== 'page') return { skip: 'not-a-page' };
  return { job: { kind: 'page', pageId: e.data.content.id, spaceKey: e.data.content.space.key } };
}

/** Created issues are always scanned (the event carries no description); updates only when the description changed. */
export function issueDescriptionJob(event: unknown): Mapped {
  const e = IssueEvent.safeParse(event);
  if (!e.success) return { skip: 'invalid-event' };
  const changed = e.data.changelog?.items.some((i) => (i.fieldId ?? i.field) === 'description');
  if (e.data.eventType === 'avi:jira:updated:issue' && !changed) return { skip: 'description-unchanged' };
  return { job: { kind: 'issue', issueKey: e.data.issue.key, field: 'description' } };
}

/** App-authored comments are ignored so the app's own comments never loop back into capture. */
export function commentJob(event: unknown): Mapped {
  const e = CommentEvent.safeParse(event);
  if (!e.success) return { skip: 'invalid-event' };
  if (e.data.selfGenerated || e.data.comment.author?.accountType === 'app') return { skip: 'app-authored' };
  return { job: { kind: 'comment', issueKey: e.data.issue.key, commentId: e.data.comment.id } };
}
