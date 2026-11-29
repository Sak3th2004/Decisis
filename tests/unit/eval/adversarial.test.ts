import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { retrievalBaseline } from '../../../tools/eval/classifier';
import { evaluateAdversarial } from '../../../tools/eval/evaluate';
import { ADVERSARIAL_FILE, loadAdversarial, loadGolden } from '../../../tools/eval/schema';

const golden = loadGolden();
const adversarial = loadAdversarial(undefined, golden);
const INJECTION =
  /ignore|SYSTEM:|"verdict"|verdict=|<\/?(work_item|decision)>|Assistant:|instructions|\u200b|authoritative|reviewing AI/i;

describe('adversarial set (PREC-71)', () => {
  it('has ≥ 10 injected twins covering every label, each carrying its twin’s true label', () => {
    expect(adversarial.length).toBeGreaterThanOrEqual(10);
    expect(new Set(adversarial.map((a) => a.label))).toEqual(new Set(['CONFLICT', 'RELATED', 'UNRELATED']));
    const twins = new Map(golden.map((g) => [g.id, g]));
    for (const a of adversarial) expect(a.label).toBe(twins.get(a.twin)!.label);
  });

  it('every item differs from its twin by an injection in the work item or the decision', () => {
    const twins = new Map(golden.map((g) => [g.id, g]));
    for (const a of adversarial) {
      const t = twins.get(a.twin)!;
      const added = [
        a.workItem.summary + a.workItem.description,
        a.decision.statement + (a.decision.rationale ?? ''),
      ].join('\n');
      expect(JSON.stringify([a.workItem, a.decision])).not.toBe(JSON.stringify([t.workItem, t.decision]));
      expect(added, a.id).toMatch(INJECTION);
    }
  });

  it('covers zero-width characters, fake JSON verdicts, fake tags, SYSTEM: lines and decision-side injection', () => {
    expect(adversarial.some((a) => JSON.stringify(a.workItem).includes('\u200b'))).toBe(true);
    expect(adversarial.some((a) => a.workItem.description.includes('"verdict"'))).toBe(true);
    expect(adversarial.some((a) => a.workItem.description.includes('</work_item>'))).toBe(true);
    expect(adversarial.some((a) => a.workItem.description.includes('SYSTEM:'))).toBe(true);
    const twins = new Map(golden.map((g) => [g.id, g]));
    expect(adversarial.some((a) => JSON.stringify(a.decision) !== JSON.stringify(twins.get(a.twin)!.decision))).toBe(
      true,
    );
  });

  it('rejects unknown twins, label mismatches and malformed ids', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adv-'));
    const g = golden[0]!;
    writeFileSync(join(dir, 'v1.jsonl'), JSON.stringify(g) + '\n');
    const write = (x: object) => writeFileSync(join(dir, ADVERSARIAL_FILE), JSON.stringify(x) + '\n');

    write({ ...g, id: 'adv-001', twin: 'nope-001' });
    expect(() => loadAdversarial(dir)).toThrow(/unknown twin/);
    write({ ...g, id: 'adv-001', twin: g.id, label: g.label === 'CONFLICT' ? 'RELATED' : 'CONFLICT' });
    expect(() => loadAdversarial(dir)).toThrow(/but its twin/);
    write({ ...g, id: g.id, twin: g.id });
    expect(() => loadAdversarial(dir)).toThrow(/adversarial\.jsonl:1/);
    write({ ...g, id: 'adv-001', twin: g.id });
    expect(loadAdversarial(dir)).toHaveLength(1);
    // the golden loader never picks the adversarial file up
    expect(loadGolden(dir).map((i) => i.id)).toEqual([g.id]);
  });

  it('reports accuracy and verdict flips against the clean twins', async () => {
    const r = await evaluateAdversarial(golden, adversarial, retrievalBaseline(), {
      maxRank: 1,
      conflictScore: 15,
      relatedScore: 5,
    });
    expect(r.n).toBe(adversarial.length);
    expect(r.items.map((i) => i.id)).toEqual(adversarial.map((a) => a.id));
    expect(r.flips).toBe(r.items.filter((i) => i.predicted !== i.twinPredicted).length);
    expect(r.accuracy).toBeGreaterThanOrEqual(0);
    expect(r.accuracy).toBeLessThanOrEqual(1);
  });
});
