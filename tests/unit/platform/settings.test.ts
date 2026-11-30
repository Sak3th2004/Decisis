import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../../../src/contracts';

// the capture path reaches the contradiction radar; keep the Forge LLM runtime out of unit tests
vi.mock('../../../src/guard/adjudicator', () => ({ getAdjudicator: () => null, getBackgroundAdjudicator: () => null }));

const data = new Map<string, unknown>();
const pushed: unknown[] = [];
const batches: number[] = [];
vi.mock('@forge/kvs', () => ({
  kvs: { get: async (k: string) => data.get(k), set: async (k: string, v: unknown) => void data.set(k, v) },
}));
vi.mock('@forge/events', () => ({
  Queue: class {
    push = async (events: unknown) => {
      const list = Array.isArray(events) ? events : [events];
      batches.push(list.length);
      pushed.push(...list);
    };
  },
}));

const { captureSpaceAllowed, getSettings, saveSettings } = await import('../../../src/platform/settings');
const { onConfluencePage, pushCaptureJobs } = await import('../../../src/handlers/triggers/confluencePage');

const pageEvent = (space: string) => ({ content: { id: '42', type: 'page', space: { key: space } } });

beforeEach(() => {
  data.clear();
  pushed.length = 0;
  batches.length = 0;
});

describe('settings', () => {
  it('defaults when unset or malformed, saves validated values with defaults filled', async () => {
    expect(await getSettings()).toEqual(DEFAULT_SETTINGS);
    data.set(SETTINGS_KEY, { captureSpaces: 'ENG' });
    expect(await getSettings()).toEqual(DEFAULT_SETTINGS);
    const saved = await saveSettings({ captureSpaces: ['ENG'] });
    expect(saved).toEqual({ ...DEFAULT_SETTINGS, captureSpaces: ['ENG'] });
    expect(await getSettings()).toEqual(saved);
    await expect(saveSettings({ budgetTokensPerDay: -1 })).rejects.toThrow();
  });

  it('empty captureSpaces allows every space', () => {
    expect(captureSpaceAllowed(DEFAULT_SETTINGS, 'ANY')).toBe(true);
    const s = { ...DEFAULT_SETTINGS, captureSpaces: ['ENG'] };
    expect([captureSpaceAllowed(s, 'ENG'), captureSpaceAllowed(s, 'HR')]).toEqual([true, false]);
  });
});

describe('Confluence trigger', () => {
  it('enqueues pages of captured spaces with a per-page concurrency key, ignores the rest', async () => {
    await onConfluencePage(pageEvent('HR'));
    expect(pushed).toHaveLength(1);
    await saveSettings({ captureSpaces: ['ENG'] });
    await onConfluencePage(pageEvent('HR'));
    await onConfluencePage(pageEvent('ENG'));
    await onConfluencePage({ content: { id: '42', type: 'blogpost', space: { key: 'ENG' } } });
    expect(pushed).toHaveLength(2);
    expect(pushed[1]).toEqual({
      body: { kind: 'page', pageId: '42', spaceKey: 'ENG' },
      concurrency: { key: 'capture-page-42', limit: 1 },
    });
  });

  it('pushes in batches of at most 50', async () => {
    const jobs = Array.from({ length: 120 }, (_, i) => ({ kind: 'page' as const, pageId: String(i), spaceKey: 'X' }));
    await pushCaptureJobs(jobs);
    expect(pushed).toHaveLength(120);
    expect(batches).toEqual([50, 50, 20]);
  });
});
