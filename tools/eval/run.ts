// npm run eval [-- --classifier <name>]  → prints a summary, writes tools/eval/report.json and report.md.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { CLASSIFIERS } from './classifier';
import { evaluate, toMarkdown } from './evaluate';
import { loadGolden } from './schema';

const { values } = parseArgs({ options: { classifier: { type: 'string', default: 'retrieval-baseline' } } });
const make = CLASSIFIERS[values.classifier];
if (!make) {
  console.error(`Unknown classifier "${values.classifier}". Known: ${Object.keys(CLASSIFIERS).join(', ')}`);
  process.exit(2);
}

const report = await evaluate(loadGolden(), make());
const md = toMarkdown(report);
writeFileSync(new URL('./report.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
writeFileSync(new URL('./report.md', import.meta.url), md);
console.log(md);
