import { z } from 'zod';

/** Queue payloads. Every consumer validates with these and must be idempotent (duplicates happen). */
export const CaptureJob = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('page'), pageId: z.string().regex(/^\d+$/), spaceKey: z.string() }),
  z.object({ kind: z.literal('issue'), issueKey: z.string(), field: z.literal('description') }),
  z.object({ kind: z.literal('comment'), issueKey: z.string(), commentId: z.string() }),
]);
export const GuardJob = z.object({
  issueKey: z.string(),
  reason: z.enum(['created', 'updated', 'recheck', 'reconcile']),
});
export const BackfillJob = z.object({
  target: z.enum(['space', 'project']),
  key: z.string(),
  cursor: z.string().nullable(),
  startedAt: z.string(),
});
export const MaintenanceJob = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('migrate') }),
  z.object({ kind: z.literal('purge') }),
]);

export type CaptureJob = z.infer<typeof CaptureJob>;
export type GuardJob = z.infer<typeof GuardJob>;
export type BackfillJob = z.infer<typeof BackfillJob>;
export type MaintenanceJob = z.infer<typeof MaintenanceJob>;
