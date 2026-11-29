import { z } from 'zod';

/** Admin settings, stored in KVS under `settings:v1`. Empty capture/guard lists mean "all". */
export const Settings = z.object({
  captureSpaces: z.array(z.string()).default([]),
  guardProjects: z.array(z.string()).default([]),
  postComments: z.boolean().default(false),
  budgetTokensPerDay: z.number().int().min(0).default(300_000),
  /** Admin may lower the lifetime AI spend cap (USD) below the developer's ceiling; never raise it. */
  aiSpendCapUsd: z.number().min(0).max(100).optional(),
  sensitivity: z.enum(['strict', 'balanced', 'lenient']).default('balanced'),
});
export type Settings = z.infer<typeof Settings>;
export const DEFAULT_SETTINGS: Settings = Settings.parse({});
export const SETTINGS_KEY = 'settings:v1';
