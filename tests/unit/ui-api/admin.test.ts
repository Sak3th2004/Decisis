import { describe, expect, it, vi } from 'vitest';
import { ADMIN_MODULE_KEY, adminAllowed } from '../../../src/ui-api/admin';

const admin = () => vi.fn(async () => true);

describe('adminAllowed', () => {
  it('allows a Jira administrator on the admin page', async () => {
    expect(await adminAllowed({ moduleKey: ADMIN_MODULE_KEY, accountId: 'acc-1' }, admin())).toBe(true);
  });

  it.each([
    ['the Register', { moduleKey: 'decision-register', accountId: 'acc-1' }],
    ['the issue panel', { moduleKey: 'decision-guard-panel', accountId: 'acc-1' }],
    ['no module', { accountId: 'acc-1' }],
    ['no user', { moduleKey: ADMIN_MODULE_KEY }],
    ['no context', undefined],
  ])('refuses a call from %s without asking the admin check', async (_, context) => {
    const isAdmin = admin();
    expect(await adminAllowed(context, isAdmin)).toBe(false);
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it('refuses a non-administrator, and a failing permission check means no', async () => {
    const ctx = { moduleKey: ADMIN_MODULE_KEY, accountId: 'acc-1' };
    expect(await adminAllowed(ctx, async () => false)).toBe(false);
    expect(await adminAllowed(ctx, () => Promise.reject(new Error('403')))).toBe(false);
  });
});
