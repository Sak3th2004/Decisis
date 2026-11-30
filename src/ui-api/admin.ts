// Admin-only resolver gate. Every UI module (issue panel, Register, byline, admin page) shares one resolver
// function, so any signed-in user could invoke an admin resolver from their own browser: admin resolvers answer
// only when called from the admin page AND the caller is a Jira administrator (checked as the user).
export const ADMIN_MODULE_KEY = 'precedent-admin';

export async function adminAllowed(
  context: { moduleKey?: unknown; accountId?: unknown } | undefined,
  isAdmin: () => Promise<boolean>,
): Promise<boolean> {
  if (context?.moduleKey !== ADMIN_MODULE_KEY) return false;
  if (typeof context.accountId !== 'string' || !context.accountId) return false;
  return isAdmin().catch(() => false);
}
