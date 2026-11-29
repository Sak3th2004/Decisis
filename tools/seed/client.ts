// Minimal REST client for the seeder; credentials come from the environment (.env), never from code.
const env = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing ${k}. Run with: node --env-file=.env --import tsx tools/seed/seed.ts`);
  return v;
};

const site = env('ATLASSIAN_SITE')
  .replace(/^https?:\/\//, '')
  .replace(/\/$/, '');
const auth = 'Basic ' + Buffer.from(`${env('ATLASSIAN_EMAIL')}:${env('ATLASSIAN_API_TOKEN')}`).toString('base64');

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`https://${site}${path}`, {
    method,
    headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

export const siteUrl = `https://${site}`;
