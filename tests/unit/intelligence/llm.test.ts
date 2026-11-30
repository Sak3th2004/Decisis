import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createFakeDb, type FakeDb } from '../../fakes/sqliteDb';

// The Forge adapter's cap wiring, with Forge LLM, KVS and SQL replaced by in-memory stand-ins (no live calls).
const h = vi.hoisted(() => ({
  kv: new Map<string, unknown>(),
  db: null as unknown as FakeDb, // one database per file: the adapter's guard creates its ledger row once per module
  chat: null as unknown as (req: unknown) => Promise<unknown>,
}));

vi.mock('@forge/llm', () => ({
  list: async () => ({
    models: [
      {
        model: 'test-haiku-1',
        status: 'active',
        class: 'haiku',
        pricing: { inputCreditsPerMillionTokens: 10, outputCreditsPerMillionTokens: 10 },
      },
    ],
  }),
  chat: (req: unknown) => h.chat(req),
}));
vi.mock('@forge/sql', () => ({
  sql: { prepare: () => ({ bindParams: () => ({ execute: async () => ({ rows: [] }) }) }) },
}));
vi.mock('../../../src/platform/kvs', () => ({
  kvGet: async <T>(k: string, s: z.ZodType<T>) => {
    const r = s.safeParse(h.kv.get(k));
    return h.kv.has(k) && r.success ? r.data : null;
  },
  kvSet: async (k: string, v: unknown) => void h.kv.set(k, v),
}));
vi.mock('../../../src/db/forgeDb', () => ({
  forgeDb: {
    query: (sql: string, p?: never[]) => h.db.query(sql, p),
    exec: (sql: string, p?: never[]) => h.db.exec(sql, p),
  },
}));

const { chatJson, completeJson, spend } = await import('../../../src/intelligence/llm');

// Structured calls answer through the forced tool (arguments as a string, as the platform returns them);
// plain chatJson reads the text content.
const reply = (text: string) => ({
  choices: [
    {
      finish_reason: 'tool_use',
      message: { content: text, tool_calls: [{ function: { name: 'submit_answer', arguments: text } }] },
    },
  ],
  usage: { input_tokens: 100, output_tokens: 10 },
});
const ledger = () =>
  h.db.sqlite.prepare('SELECT spent_micros AS spent, reserved_micros AS reserved FROM spend_ledger').get();

beforeEach(() => {
  h.kv.clear();
  h.db ??= createFakeDb();
  h.db.sqlite.exec('UPDATE spend_ledger SET spent_micros = 0, reserved_micros = 0, reserved_at = 0');
  vi.stubEnv('PRECEDENT_AI_CAP_USD', '0.01'); // 10,000 micros
});

describe('chat under the spend cap', () => {
  it('settles a successful call at its actual cost', async () => {
    h.chat = async () => reply('{"ok":true}');
    const r = await completeJson('test', 'haiku', 'sys', 'user', 50, z.object({ ok: z.boolean() }));
    expect(r).toEqual({ ok: true });
    // 100 in + 10 out at 10 credits/M: 100 + 50 micros
    expect(ledger()).toEqual({ spent: 150, reserved: 0 });
  });

  it('refreshes a cached model list that lacks pricing instead of charging the worst-case rate', async () => {
    // an older cache entry: model known, no pricing
    h.kv.set('llm:models', { at: Date.now(), models: [{ model: 'test-haiku-1', status: 'active', class: 'haiku' }] });
    h.chat = async () => reply('{"ok":true}');
    await completeJson('test', 'haiku', 'sys', 'user', 50, z.object({ ok: z.boolean() }));
    // live rate (10 credits/M) → 150 micros; the fail-safe 50 credits/M would have charged 750
    expect(ledger()).toEqual({ spent: 150, reserved: 0 });
  });

  it('forces the answer tool, whose parameters are the schema', async () => {
    let req: { tools?: { function: { name: string; parameters: { properties: object } } }[]; tool_choice?: unknown } =
      {};
    h.chat = async (r) => ((req = r as typeof req), reply('{"ok":true}'));
    await completeJson('test', 'haiku', 'sys', 'user', 50, z.object({ ok: z.boolean() }));
    expect(req.tool_choice).toEqual({ type: 'function', function: { name: 'submit_answer' } });
    expect(Object.keys(req.tools![0]!.function.parameters.properties)).toEqual(['ok']);
  });

  it('treats a reply cut off before the tool call (hidden output at max_tokens) as invalid: one repair, then null', async () => {
    let calls = 0;
    h.chat = async () => (
      calls++,
      {
        choices: [{ finish_reason: 'max_tokens', message: { content: [] } }],
        usage: { input_tokens: 100, output_tokens: 50 },
      }
    );
    expect(await completeJson('test', 'haiku', 'sys', 'user', 50, z.object({ ok: z.boolean() }))).toBeNull();
    expect(calls).toBe(2);
  });

  it('releases the reservation when the call fails', async () => {
    h.chat = async () => {
      throw new Error('model unavailable');
    };
    await expect(chatJson('test', 'haiku', 'sys', 'user', 50)).rejects.toThrow('model unavailable');
    expect(ledger()).toEqual({ spent: 0, reserved: 0 });
  });

  it('refuses without calling the model once the cap is reached, and background stops at its share', async () => {
    let calls = 0;
    h.chat = async () => (calls++, reply('{"ok":true}'));
    await spend.settle((await spend.reserve(5_000))!, 5_000);
    const big = 'x'.repeat(8_000); // ~2,000 tokens ≈ 2,000 micros worst case
    expect(await completeJson('t', 'haiku', 's', big, 50, z.object({ ok: z.boolean() }), { background: true })).toBe(
      null,
    );
    expect(calls).toBe(0);
    expect(await completeJson('t', 'haiku', 's', big, 50, z.object({ ok: z.boolean() }))).toEqual({ ok: true });
    await spend.settle((await spend.reserve(4_800))!, 4_800);
    await expect(chatJson('t', 'haiku', 's', big, 50)).rejects.toThrow('spend cap');
    expect(calls).toBe(1);
  });
});
