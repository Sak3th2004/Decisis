import { effectiveCapMicros } from '../intelligence/spend';
import type { Settings } from '../contracts';

export const SPACE_KEY = /^[A-Z][A-Z0-9_]{1,254}$/i;
export const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,9}$/;
export const MAX_BUDGET_TOKENS = 1_000_000;

/** Developer ceiling (USD) for the AI spend cap: the environment value or the built-in default. */
export const developerCapUsd = (envValue: string | undefined): number => effectiveCapMicros(envValue, undefined) / 1e6;

export type FieldName = 'captureSpaces' | 'guardProjects' | 'budgetTokensPerDay' | 'aiSpendCapUsd';
export type FieldErrors = Partial<Record<FieldName, string>>;
export type SettingsForm = {
  captureSpaces: string;
  guardProjects: string;
  postComments: boolean;
  budgetTokensPerDay: string;
  aiSpendCapUsd: string;
};

/** Splits on commas/whitespace, uppercases, dedupes; `bad` is the first key that does not match. */
export function parseKeys(raw: string, pattern: RegExp): { keys: string[]; bad: string | null } {
  const keys = [
    ...new Set(
      raw
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((k) => k.toUpperCase()),
    ),
  ];
  return { keys, bad: keys.find((k) => !pattern.test(k)) ?? null };
}

/** Field errors carry the offending value (keys) or 'range'; the UI turns them into copy. */
export function validateSettingsForm(
  form: SettingsForm,
  devCapUsd: number,
  base: Settings,
): { ok: true; settings: Settings } | { ok: false; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const spaces = parseKeys(form.captureSpaces, SPACE_KEY);
  if (spaces.bad) errors.captureSpaces = spaces.bad;
  const projects = parseKeys(form.guardProjects, PROJECT_KEY);
  if (projects.bad) errors.guardProjects = projects.bad;
  const raw = form.budgetTokensPerDay.trim();
  const budget = Number(raw);
  if (raw === '' || !Number.isInteger(budget) || budget < 0 || budget > MAX_BUDGET_TOKENS)
    errors.budgetTokensPerDay = 'range';
  let cap: number | undefined;
  if (form.aiSpendCapUsd.trim() !== '') {
    cap = Number(form.aiSpendCapUsd);
    if (!Number.isFinite(cap) || cap < 0 || cap > devCapUsd) errors.aiSpendCapUsd = 'range';
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    settings: {
      ...base,
      captureSpaces: spaces.keys,
      guardProjects: projects.keys,
      postComments: form.postComments,
      budgetTokensPerDay: budget,
      aiSpendCapUsd: cap,
    },
  };
}

export function parseBackfillKey(target: 'space' | 'project', raw: string): string | null {
  const k = raw.trim().toUpperCase();
  return (target === 'space' ? SPACE_KEY : PROJECT_KEY).test(k) ? k : null;
}
