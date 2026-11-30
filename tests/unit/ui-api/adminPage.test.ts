import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../../src/contracts';
import type { Db } from '../../../src/db/db';
import {
  developerCapUsd,
  parseBackfillKey,
  parseKeys,
  PROJECT_KEY,
  validateSettingsForm,
  type SettingsForm,
} from '../../../src/ui-api/adminSettings';
import { buildChecklist, spendLevel } from '../../../src/ui-api/checklist';
import { purgeRunning, purgeStep, PURGE_BATCH, PURGE_TABLES, type PurgeStatus } from '../../../src/ui-api/purge';
import { createFakeDb } from '../../fakes/sqliteDb';

const form = (over: Partial<SettingsForm> = {}): SettingsForm => ({
  captureSpaces: '',
  guardProjects: '',
  postComments: false,
  budgetTokensPerDay: '300000',
  aiSpendCapUsd: '',
  ...over,
});

describe('settings validation', () => {
  it('normalises, dedupes and treats empty as all', () => {
    const r = validateSettingsForm(
      form({ captureSpaces: 'eng, ENG  dev_1', guardProjects: 'abc,abc' }),
      3,
      DEFAULT_SETTINGS,
    );
    expect(r.ok && r.settings.captureSpaces).toEqual(['ENG', 'DEV_1']);
    expect(r.ok && r.settings.guardProjects).toEqual(['ABC']);
    const empty = validateSettingsForm(form(), 3, DEFAULT_SETTINGS);
    expect(empty.ok && empty.settings.captureSpaces).toEqual([]);
  });

  it('reports invalid keys and budget range', () => {
    const r = validateSettingsForm(
      form({ guardProjects: 'AB-1', captureSpaces: '1X', budgetTokensPerDay: '1000001' }),
      3,
      DEFAULT_SETTINGS,
    );
    expect(r).toEqual({
      ok: false,
      errors: { captureSpaces: '1X', guardProjects: 'AB-1', budgetTokensPerDay: 'range' },
    });
    expect(validateSettingsForm(form({ budgetTokensPerDay: '1.5' }), 3, DEFAULT_SETTINGS).ok).toBe(false);
    expect(validateSettingsForm(form({ budgetTokensPerDay: '' }), 3, DEFAULT_SETTINGS).ok).toBe(false);
    expect(validateSettingsForm(form({ budgetTokensPerDay: '0' }), 3, DEFAULT_SETTINGS).ok).toBe(true);
  });

  it('lets the cap only be lowered', () => {
    expect(validateSettingsForm(form({ aiSpendCapUsd: '4' }), 3, DEFAULT_SETTINGS).ok).toBe(false);
    expect(validateSettingsForm(form({ aiSpendCapUsd: '-1' }), 3, DEFAULT_SETTINGS).ok).toBe(false);
    expect(validateSettingsForm(form({ aiSpendCapUsd: 'x' }), 3, DEFAULT_SETTINGS).ok).toBe(false);
    const ok = validateSettingsForm(form({ aiSpendCapUsd: '2.5' }), 3, DEFAULT_SETTINGS);
    expect(ok.ok && ok.settings.aiSpendCapUsd).toBe(2.5);
    const empty = validateSettingsForm(form(), 3, { ...DEFAULT_SETTINGS, aiSpendCapUsd: 1 });
    expect(empty.ok && empty.settings.aiSpendCapUsd).toBeUndefined();
  });

  it('shows the developer cap from the environment or the default', () => {
    expect(developerCapUsd('2')).toBe(2);
    expect(developerCapUsd(undefined)).toBeGreaterThan(0);
  });

  it('validates backfill keys', () => {
    expect(parseBackfillKey('space', ' eng ')).toBe('ENG');
    expect(parseBackfillKey('space', '_RECONCILE')).toBeNull();
    expect(parseBackfillKey('project', 'ABCDEFGHIJK')).toBeNull();
    expect(parseBackfillKey('project', 'ab1')).toBe('AB1');
    expect(parseKeys('', PROJECT_KEY)).toEqual({ keys: [], bad: null });
  });
});

describe('checklist and spend level', () => {
  it('maps inputs to states', () => {
    const r = buildChecklist({ confluence: true, decisions: 0, ai: null, twg: false });
    expect(r.map((i) => i.ok)).toEqual([true, false, null, false]);
    expect(buildChecklist({ confluence: null, decisions: null, ai: true, twg: true })[1]?.ok).toBeNull();
    expect(buildChecklist({ confluence: true, decisions: 3, ai: true, twg: true })[1]?.ok).toBe(true);
  });
  it('warns at 80 % and errors at 100 %', () => {
    expect(spendLevel(79, 100)).toBe('ok');
    expect(spendLevel(80, 100)).toBe('warn');
    expect(spendLevel(100, 100)).toBe('full');
    expect(spendLevel(0, 0)).toBe('full');
  });
});

// node:sqlite has no DELETE ... LIMIT; rewrite it the way MySQL reads it.
const limited = (db: Db): Db => ({
  query: (s, p) => db.query(s, p),
  exec: (s, p) =>
    db.exec(
      s.replace(/DELETE FROM (\w+) LIMIT (\d+)/, 'DELETE FROM $1 WHERE rowid IN (SELECT rowid FROM $1 LIMIT $2)'),
      p,
    ),
});

describe('purge', () => {
  const setup = () => {
    const fake = createFakeDb();
    const sql: string[] = [];
    const db: Db = { query: limited(fake).query, exec: (s, p) => (sql.push(s), limited(fake).exec(s, p)) };
    let status: PurgeStatus | null = null;
    let cursors = 2;
    let queued = 0;
    const deps = {
      db,
      deleteCursorBatch: async () => (cursors > 0 ? cursors-- : 0),
      getStatus: async () => status,
      setStatus: async (s: PurgeStatus) => void (status = s),
      next: async () => void queued++,
      now: () => '2026-01-01T00:00:00.000Z',
    };
    return {
      fake,
      deps,
      sql,
      get status() {
        return status;
      },
      get queued() {
        return queued;
      },
    };
  };

  it('deletes in bounded batches, only the listed tables, and never spend or usage', async () => {
    const t = setup();
    for (let i = 0; i < PURGE_BATCH + 5; i++)
      await t.fake.exec('INSERT INTO term_postings (term, decision_id, field, tf) VALUES (?, ?, ?, 1)', [
        't' + i,
        'd',
        'f',
      ]);
    await t.fake.exec(
      'INSERT INTO llm_usage (day, purpose, model, calls, input_tokens, output_tokens) VALUES (?,?,?,1,1,1)',
      ['2026-01-01', 'p', 'm'],
    );
    const spendBefore = await t.fake.query('SELECT * FROM spend_ledger');
    let steps = 0;
    while (t.status?.state !== 'done' && steps++ < 20) await purgeStep(t.deps);
    expect(t.status?.state).toBe('done');
    expect(t.status?.deleted).toBeGreaterThanOrEqual(PURGE_BATCH + 5 + 2); // plus any seeded corpus_stats row
    expect((await t.fake.query('SELECT COUNT(*) AS n FROM term_postings'))[0]).toEqual({ n: 0 });
    expect((await t.fake.query('SELECT COUNT(*) AS n FROM llm_usage'))[0]).toEqual({ n: 1 });
    expect(await t.fake.query('SELECT * FROM spend_ledger')).toEqual(spendBefore);
    const tables = new Set(t.sql.map((s) => /DELETE FROM (\w+) LIMIT/.exec(s)?.[1]));
    expect([...tables].every((x) => (PURGE_TABLES as readonly (string | undefined)[]).includes(x))).toBe(true);
    expect(t.sql.every((s) => s.endsWith(`LIMIT ${PURGE_BATCH}`))).toBe(true);
    expect(t.queued).toBeGreaterThanOrEqual(3);
    expect((await purgeStep(t.deps)).state).toBe('done'); // idempotent once done
  });

  it('detects a running purge unless stale', () => {
    const s: PurgeStatus = {
      state: 'running',
      startedAt: '',
      updatedAt: new Date(1_000_000).toISOString(),
      deleted: 0,
    };
    expect(purgeRunning(s, 1_000_000 + 1000)).toBe(true);
    expect(purgeRunning(s, 1_000_000 + 11 * 60_000)).toBe(false);
    expect(purgeRunning(null, 0)).toBe(false);
  });
});
