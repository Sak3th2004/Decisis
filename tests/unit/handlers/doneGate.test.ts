import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWorkItem = vi.fn();
const blockingConflicts = vi.fn();
const getSettings = vi.fn();
vi.mock('../../../src/handlers/consumers/guardConsumer', () => ({ fetchWorkItem }));
vi.mock('../../../src/guard/gate', async (orig) => ({
  ...(await orig<typeof import('../../../src/guard/gate')>()),
  blockingConflicts,
}));
vi.mock('../../../src/platform/settings', () => ({ getSettings }));
vi.mock('../../../src/db/forgeDb', () => ({ forgeDb: {} }));

const { doneGate } = await import('../../../src/handlers/validators/doneGate');

const ITEM = { text: 'Call the processor directly', project: 'PAY', labels: [], done: false };
const args = { issue: { key: 'PAY-7' }, transition: { from: { id: '1' }, to: { id: '3' } } };

beforeEach(() => {
  vi.resetAllMocks();
  fetchWorkItem.mockResolvedValue(ITEM);
  getSettings.mockResolvedValue({ guardProjects: [] });
  blockingConflicts.mockResolvedValue([]);
});

describe('doneGate', () => {
  it('allows the transition when nothing is unanswered', async () => {
    expect(await doneGate(args)).toEqual({ result: true });
    expect(blockingConflicts).toHaveBeenCalledWith({}, 'PAY-7', ITEM.text);
  });

  it('refuses with a message naming the decision', async () => {
    blockingConflicts.mockResolvedValue(['DEC-4']);
    const r = await doneGate(args);
    expect(r.result).toBe(false);
    expect(r.errorMessage).toContain('DEC-4');
  });

  it('allows work in projects Decisis does not guard', async () => {
    getSettings.mockResolvedValue({ guardProjects: ['OPS'] });
    blockingConflicts.mockResolvedValue(['DEC-4']);
    expect(await doneGate(args)).toEqual({ result: true });
  });

  it('fails open on bad input, a missing work item, or any fault', async () => {
    expect(await doneGate({})).toEqual({ result: true });
    fetchWorkItem.mockResolvedValueOnce(null);
    expect(await doneGate(args)).toEqual({ result: true });
    fetchWorkItem.mockRejectedValueOnce(new Error('issue fetch failed: 503'));
    expect(await doneGate(args)).toEqual({ result: true });
    blockingConflicts.mockRejectedValueOnce(new Error('sql down'));
    expect(await doneGate(args)).toEqual({ result: true });
  });
});
