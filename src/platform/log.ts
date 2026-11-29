// Structured JSON logs. Strings are cut to 80 chars so user content never lands in logs in full.
const MAX = 80;
// Redact secret-bearing keys (apiToken, password, authorization) but not counters like inputTokens.
const SECRET = /(token|secret|authorization|password|cookie)$/i;

type Fields = Record<string, unknown>;

export function redact(fields: Fields): Fields {
  const out: Fields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (SECRET.test(k)) out[k] = '[redacted]';
    else if (typeof v === 'string') out[k] = v.length > MAX ? `${v.slice(0, MAX)}…` : v;
    else out[k] = v;
  }
  return out;
}

const write = (level: string, evt: string, fields: Fields) =>
  // eslint-disable-next-line no-console -- this is the single sanctioned log sink
  console.log(JSON.stringify({ level, evt, ...redact(fields) }));

export const log = {
  info: (evt: string, fields: Fields = {}) => write('info', evt, fields),
  warn: (evt: string, fields: Fields = {}) => write('warn', evt, fields),
  error: (evt: string, fields: Fields = {}) => write('error', evt, fields),
};
