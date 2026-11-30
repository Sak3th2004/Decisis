// Pure Jira issue event → GuardJob mapping, and the guard project allow-list. No Forge imports.
import { z } from 'zod';
import type { GuardJob, Settings } from '../contracts';

const IssueEvent = z.object({
  eventType: z.enum(['avi:jira:created:issue', 'avi:jira:updated:issue']),
  issue: z.object({
    key: z.string().min(1),
    fields: z.object({ project: z.object({ key: z.string() }).optional() }).optional(),
  }),
  changelog: z
    .object({ items: z.array(z.object({ field: z.string().optional(), fieldId: z.string().optional() })) })
    .optional(),
  selfGenerated: z.boolean().optional(),
});

/** Only the text the guard reads; label or status edits never re-run it. */
const GUARDED_FIELDS = new Set(['summary', 'description']);

/** Empty guardProjects means every project is guarded. */
export const guardProjectAllowed = (settings: Settings, projectKey: string | null | undefined): boolean =>
  settings.guardProjects.length === 0 || (!!projectKey && settings.guardProjects.includes(projectKey));

export function guardJobFor(event: unknown, settings: Settings): { job: GuardJob } | { skip: string } {
  const e = IssueEvent.safeParse(event);
  if (!e.success) return { skip: 'invalid-event' };
  if (e.data.selfGenerated) return { skip: 'app-generated' };
  const project = e.data.issue.fields?.project?.key;
  // without a project key in the event the consumer checks the allow-list after fetching the issue
  if (project && !guardProjectAllowed(settings, project)) return { skip: 'project-not-guarded' };
  if (e.data.eventType === 'avi:jira:created:issue') return { job: { issueKey: e.data.issue.key, reason: 'created' } };
  const changed = e.data.changelog?.items.some((i) => GUARDED_FIELDS.has(i.fieldId ?? i.field ?? ''));
  return changed ? { job: { issueKey: e.data.issue.key, reason: 'updated' } } : { skip: 'text-unchanged' };
}
