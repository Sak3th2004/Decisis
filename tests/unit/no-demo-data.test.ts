import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = resolve(__dirname, '../../tools/ci/no-demo-data.sh');

function scan(files: Record<string, string>): { ok: boolean; out: string } {
  const root = mkdtempSync(join(tmpdir(), 'prec-gate-'));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  try {
    return { ok: true, out: execFileSync('bash', [script, root], { encoding: 'utf8' }) };
  } catch (e) {
    return { ok: false, out: String((e as { stdout?: string }).stdout ?? '') };
  }
}

describe('no-demo-data CI gate', () => {
  it('passes clean product code', () => {
    expect(scan({ 'src/a.ts': 'export const ref = (seq: number) => `DEC-${seq}`; // UTF-8, SHA-256' }).ok).toBe(true);
  });

  it.each([
    ['demo flag', 'if (isDemo) {}'],
    ['decision id', "const id = 'DEC-12';"],
    ['issue key', "const key = 'PAY-42';"],
    ['model id', "const m = 'claude-haiku-5-5';"],
  ])('fails on %s', (_label, code) => {
    const r = scan({ 'src/x.ts': code });
    expect(r.ok).toBe(false);
  });

  it('ignores tests and tools', () => {
    expect(scan({ 'tests/x.ts': "const key = 'PAY-42';", 'src/ok.ts': 'export {}' }).ok).toBe(true);
  });
});
