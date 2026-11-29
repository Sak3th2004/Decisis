import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import * as entry from '../../src/index';

type Manifest = {
  modules: { function: { key: string; handler: string }[]; action: { key: string; actionVerb: string }[] } & Record<
    string,
    unknown
  >;
};
const manifest = parse(readFileSync(resolve(__dirname, '../../manifest.yml'), 'utf8')) as Manifest;

describe('manifest wiring', () => {
  it('exports every handler referenced as index.<name>', () => {
    const missing = manifest.modules.function
      .map((f) => f.handler.replace(/^index\./, ''))
      .filter((name) => typeof (entry as Record<string, unknown>)[name] !== 'function');
    expect(missing).toEqual([]);
  });

  it('declares no egress or remotes (runs on Atlassian only)', () => {
    const raw = manifest as unknown as Record<string, unknown>;
    expect(raw.remotes).toBeUndefined();
    expect((raw.permissions as Record<string, unknown>).external).toBeUndefined();
  });

  it('keeps every Rovo action GET-only', () => {
    const verbs = manifest.modules.action.map((a) => a.actionVerb);
    expect(new Set(verbs)).toEqual(new Set(['GET']));
  });
});
