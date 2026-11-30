// npm run eval [-- --classifier retrieval-baseline|guard] [--recorded <calls.jsonl>] [--plan <planned.jsonl>]
//   → prints a summary, writes tools/eval/report.json and report.md. Never calls an LLM.
//   --plan: runs the guard over the whole grid and writes every adjudication it would ask for (the input for the
//           one-off dev-site recording), with an upper-bound cost; no report.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { retrievalBaseline, type Classifier } from './classifier';
import { evaluate, toMarkdown } from './evaluate';
import { GuardUnavailable, guardClassifier, loadRecording, planCostMicroUsd, unrecorded, type Plan } from './guard';
import { loadAdversarial, loadGolden } from './schema';

const { values } = parseArgs({
  options: {
    classifier: { type: 'string', default: 'retrieval-baseline' },
    recorded: { type: 'string' },
    plan: { type: 'string' },
  },
});

const golden = loadGolden();
const adversarial = loadAdversarial(undefined, golden);
const recording = values.recorded ? loadRecording(values.recorded) : undefined;
const plan: Plan | undefined = values.plan ? new Map() : undefined;

const CLASSIFIERS: Record<string, () => Classifier> = {
  'retrieval-baseline': retrievalBaseline as () => Classifier,
  guard: () => guardClassifier({ recording, plan }) as Classifier,
};
const make = CLASSIFIERS[values.classifier];
if (!make) {
  console.error(`Unknown classifier "${values.classifier}". Known: ${Object.keys(CLASSIFIERS).join(', ')}`);
  process.exit(2);
}
if ((recording || plan) && values.classifier !== 'guard') {
  console.error('--recorded and --plan only apply to --classifier guard');
  process.exit(2);
}
if (recording) {
  const missing = unrecorded([...golden, ...adversarial], recording);
  if (missing.length) console.warn(`recording has no calls for ${missing.length} item(s): ${missing.join(', ')}`);
}

let report;
try {
  report = await evaluate(golden, make(), adversarial);
} catch (e) {
  if (!(e instanceof GuardUnavailable)) throw e;
  console.log(e.message);
  process.exit(0);
}

if (plan && values.plan) {
  writeFileSync(values.plan, [...plan.values()].map((c) => JSON.stringify(c) + '\n').join(''));
  const items = new Set([...plan.values()].map((c) => c.id)).size;
  const pairs: Plan = new Map([...plan].filter(([, c]) => c.pair));
  const usd = (p: Plan) => `$${(planCostMicroUsd(p) / 1e6).toFixed(2)}`;
  console.log(
    `Planned ${plan.size} adjudications for ${items} items → ${values.plan} (upper bound ${usd(plan)} at fallback rates).\n` +
      `Only the ${pairs.size} "pair": true calls can change a metric (upper bound ${usd(pairs)}).`,
  );
  process.exit(0);
}

const md = toMarkdown(report);
writeFileSync(new URL('./report.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
writeFileSync(new URL('./report.md', import.meta.url), md);
console.log(md);
