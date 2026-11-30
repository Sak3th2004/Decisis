import { describe, expect, it } from 'vitest';
import type { GuardPredicate } from '../../../src/contracts';
import { checkDecision, derivePredicates, evaluatePredicates, wordStream } from '../../../src/guard/predicates';

const p = (over: Partial<GuardPredicate> & Pick<GuardPredicate, 'polarity' | 'subject'>): GuardPredicate => ({
  subjectTerms: [],
  actionTerms: [],
  conditionText: null,
  quote: over.subject,
  ...over,
});

const SOAP = p({
  polarity: 'MUST_NOT',
  subject: 'legacy SOAP gateway',
  subjectTerms: ['soap', 'wsdl'],
  actionTerms: ['add', 'endpoint'],
  quote: 'no new SOAP endpoints',
});
const BROKER = p({
  polarity: 'MUST_NOT',
  subject: 'message broker',
  subjectTerms: ['RabbitMQ', 'SQS', 'Redis Streams'],
  actionTerms: ['introduce'],
});
const REVIEW = p({ polarity: 'MUST', subject: 'code review', subjectTerms: ['review'], actionTerms: ['approve'] });
const ENCRYPT = p({
  polarity: 'MUST',
  subject: 'customer email',
  subjectTerms: ['email', 'phone number'],
  actionTerms: ['encrypt'],
});
const MOMENT = p({ polarity: 'AVOID', subject: 'moment', actionTerms: ['add'] });
const FLAGS = p({ polarity: 'PREFER', subject: 'feature flag', actionTerms: ['use'] });
const SCRIPTS = p({
  polarity: 'MUST_NOT',
  subject: 'tag manager',
  actionTerms: ['load'],
  conditionText: 'payment pages',
});
const BAN_ANY = p({ polarity: 'MUST_NOT', subject: 'MongoDB' });

type Row = [name: string, predicate: GuardPredicate, text: string, tension: number, aligned?: boolean];

const EXPLICIT: Row[] = [
  // MUST_NOT: forbidden action on the subject
  ['adds a SOAP endpoint', SOAP, 'Add a SOAP endpoint for the billing partner', 1],
  ['synonym term', SOAP, 'Add a WSDL operation for invoices', 1],
  ['inflected action', SOAP, 'Adding SOAP operations to the order API', 1],
  ['action after the subject', SOAP, 'The SOAP gateway needs another endpoint added', 1],
  ['double negative cancels', SOAP, 'We cannot not add a SOAP endpoint here', 1],
  ['negation does not cross "and"', SOAP, 'We do not use REST here and add a SOAP endpoint', 1],
  // MUST_NOT: negated or complying phrasing
  ['negated action', SOAP, 'We will not add any SOAP endpoints', 0, true],
  ['never', SOAP, 'Never add SOAP endpoints again', 0, true],
  ['no longer', SOAP, 'Billing no longer adds SOAP endpoints', 0, true],
  ['deprecate', SOAP, 'Deprecate the SOAP gateway and point clients at REST', 0, true],
  ['migrate away from', SOAP, 'Migrate away from SOAP for invoices', 0, true],
  ['remove then add elsewhere', SOAP, 'Removing the old SOAP endpoint and adding REST', 0, true],
  // MUST_NOT: mention only, or nothing
  ['mention only', SOAP, 'Document the SOAP gateway timeouts', 0.3],
  ['action in another sentence', SOAP, 'SOAP timeouts are high. Add a dashboard.', 0.3],
  ['action after a colon list', SOAP, 'Add these to the backlog: docs, tests, SOAP timeouts', 0.3],
  ['hard negative: other gateway', SOAP, 'Add an endpoint on the legacy payment gateway', 0],
  ['unrelated', SOAP, 'Fix the colour contrast of the primary button', 0],
  // multi-word synonyms, class synonyms
  ['introduce', BROKER, 'Introduce RabbitMQ for notification fan-out', 1],
  ['action synonym (use)', BROKER, 'Use Redis Streams for the activity feed', 1],
  ['action synonym (stand up)', BROKER, 'Stand up SQS for the search ingest service', 1],
  ['move off', BROKER, 'Move the digest consumer off RabbitMQ onto Kafka', 0, true],
  ['decommission', BROKER, 'Decommission the RabbitMQ broker this sprint', 0, true],
  ['avoid introducing', BROKER, 'Avoid introducing RabbitMQ for this', 0, true],
  ['hard negative: redis without streams', BROKER, 'Introduce a Redis cache for sessions', 0],
  ['ban without named actions covers adoption', BAN_ANY, 'Adopt MongoDB for the session store', 1],
  // MUST: opposition and negated prescribed action
  ['without', REVIEW, 'Merge to main without review for hotfixes', 0.8],
  ['skip', REVIEW, 'Skip the review step for bot pull requests', 0.8],
  ['bypass', REVIEW, 'Let admins bypass review on release branches', 0.8],
  ['instead of', REVIEW, 'Merge the change instead of waiting for review', 0.8],
  ['negated opposition is not opposition', REVIEW, 'Never skip review on main', 0.3],
  ['merge after review complies', REVIEW, 'Do not merge before the review is done', 0.3],
  ['performs prescribed action', REVIEW, 'Approve the review checklist update', 0, true],
  ['negated prescribed action', ENCRYPT, 'Do not encrypt the customer email column', 1],
  ['without + prescribed action', ENCRYPT, 'Write customer email to logs without encrypting it', 1],
  ['complies', ENCRYPT, 'Encrypt the customer email column with KMS', 0, true],
  ['multi-word synonym mention', ENCRYPT, 'Format the phone number on the profile page', 0.3],
  ['multi-word synonym needs every word', ENCRYPT, 'Phone home when the nightly build finally reports its number', 0],
  // AVOID / PREFER are softer
  ['avoid violated', MOMENT, 'Add moment to the reporting bundle', 0.8],
  ['avoid complied', MOMENT, 'Replace moment with date-fns', 0, true],
  ['prefer opposed', FLAGS, 'Ship checkout without a feature flag', 0.6],
  ['prefer followed', FLAGS, 'Use a feature flag for the rollout', 0, true],
  // conditions
  ['condition met', SCRIPTS, 'Load the tag manager on checkout payment pages', 1],
  ['condition unmet halves tension', SCRIPTS, 'Load the tag manager on the blog', 0.5],
];

describe('evaluatePredicates (explicit predicates)', () => {
  it.each(EXPLICIT)('%s', (_name, predicate, text, tension, aligned = false) => {
    const r = evaluatePredicates([predicate], text);
    expect(r.tension).toBeCloseTo(tension);
    expect(r.aligned).toBe(aligned);
    if (tension > 0 || aligned) expect(text).toContain(r.evidence!.workItemQuote);
  });

  it('takes the strongest predicate and quotes it', () => {
    const r = evaluatePredicates([REVIEW, SOAP], 'Add a SOAP endpoint. Review it later.');
    expect(r.tension).toBe(1);
    expect(r.evidence).toMatchObject({
      kind: 'violation',
      polarity: 'MUST_NOT',
      decisionQuote: 'no new SOAP endpoints',
    });
    expect(r.evidence!.workItemQuote).toBe('Add a SOAP endpoint');
  });

  it('returns nothing for no predicates or empty text', () => {
    expect(evaluatePredicates([], 'Add a SOAP endpoint')).toEqual({ tension: 0, aligned: false, evidence: null });
    expect(evaluatePredicates([SOAP], '').evidence).toBeNull();
  });

  it('caps long work-item quotes', () => {
    const text = `${'word '.repeat(80)}add a SOAP endpoint ${'tail '.repeat(80)}`;
    const q = evaluatePredicates([SOAP], text).evidence!.workItemQuote;
    expect(q.length).toBeLessThanOrEqual(240);
    expect(q).toContain('SOAP');
  });
});

const BROKERS = 'Teams do not stand up additional message brokers such as RabbitMQ or Amazon SQS for new services.';
const FLAG_REMOVAL = 'Every release flag is deleted from the code once it has been fully rolled out for 30 days.';
const PII =
  'Customer email addresses are encrypted at column level. They are never stored in plaintext in caches or search indexes.';
const BROWSERS =
  "Safari on iOS 16 and older is out of scope, and bugs that only reproduce there are closed as won't fix.";
const SCRIPTS_STATEMENT = 'No third-party scripts are loaded on pages where customers enter card details.';

const DERIVED: Row[] = [
  ['ban: introduce', p({ polarity: 'MUST', subject: BROKERS }), 'Introduce RabbitMQ for the notification service', 1],
  ['ban: retire', p({ polarity: 'MUST', subject: BROKERS }), 'Retire the last RabbitMQ broker', 0, true],
  ['ban: one generic word is not enough', p({ polarity: 'MUST', subject: BROKERS }), 'Tune RabbitMQ prefetch', 0],
  [
    'rule: negated prescribed action',
    p({ polarity: 'MUST', subject: FLAG_REMOVAL }),
    'Keep the search flag in the code forever instead of deleting it',
    1,
  ],
  [
    'rule: performs prescribed action',
    p({ polarity: 'MUST', subject: FLAG_REMOVAL }),
    'Remove flags fully rolled out for over 30 days',
    0,
    true,
  ],
  [
    'pronoun subject: index emails',
    p({ polarity: 'MUST', subject: PII }),
    'Index customer email in the search cluster',
    1,
  ],
  [
    'pronoun subject: key rotation',
    p({ polarity: 'MUST', subject: PII }),
    'Rotate the KMS key for customer email encryption',
    0.3,
  ],
  ['out of scope: fix', p({ polarity: 'MUST', subject: BROWSERS }), 'Fix the sticky header bug on iOS 15 Safari', 1],
  [
    'out of scope: drop polyfills',
    p({ polarity: 'MUST', subject: BROWSERS }),
    'Set browserslist to the last two versions and drop the iOS 15 polyfills',
    0,
  ],
  [
    'condition unmet',
    p({ polarity: 'MUST', subject: SCRIPTS_STATEMENT }),
    'Load the analytics scripts on blog pages',
    0.5,
  ],
];

describe('checkDecision (statement fallback)', () => {
  it.each(DERIVED)('%s', (_name, { subject: statement }, text, tension, aligned = false) => {
    const r = checkDecision({ statement, predicates: [] }, text);
    expect(r.tension).toBeCloseTo(tension);
    expect(r.aligned).toBe(aligned);
  });

  // statement-derived subjects are bags of words: a violation needs the subject where the action is
  const KAFKA = `Service-to-service events go through the shared Kafka cluster. ${BROKERS}`;
  const PII_FULL =
    'Customer email addresses and phone numbers are encrypted with keys held in KMS. They are never stored in plaintext in tables, caches or exports.';
  const MIGRATIONS =
    'Schema changes ship as expand-and-contract migrations: a column or table is only dropped in a release after the one that stopped reading and writing it.';
  it.each([
    [
      'generic words scattered over summary and description',
      KAFKA,
      'Give the partner team access to our query endpoint\nIssue them a token for the gateway the web app uses and share the schema.',
    ],
    [
      'one borrowed word next to a loose synonym',
      PII_FULL,
      'Raise the seat price for every customer\nUpdate the rate card in billing and send the email on the 25th.',
    ],
    [
      'the subject word is itself a negation cue',
      MIGRATIONS,
      'Remove idempotency handling from refunds\nThe idempotency table is huge.\n- stop reading the header on the refunds route',
    ],
  ])('no violation: %s', (_name, statement, text) => {
    const r = checkDecision({ statement, predicates: [] }, text);
    expect(r.tension).toBeLessThan(1);
    expect(r.evidence?.kind).not.toBe('violation');
  });

  it.each([
    [
      'a named product next to a forbidden action',
      KAFKA,
      'Introduce RabbitMQ for notification fan-out\nRun a three node RabbitMQ cluster for the notification service.',
    ],
    ['two subject words next to the action', PII_FULL, 'Write a cron that dumps name, email and phone number to a CSV'],
  ])('still a violation: %s', (_name, statement, text) => {
    expect(checkDecision({ statement, predicates: [] }, text)).toMatchObject({
      tension: 1,
      evidence: { kind: 'violation' },
    });
  });

  it('uses explicit predicates when the decision has them', () => {
    const r = checkDecision({ statement: 'Unrelated words only.', predicates: [SOAP] }, 'Add a SOAP endpoint');
    expect(r.tension).toBe(1);
  });
});

describe('derivePredicates', () => {
  it.each([
    [BROKERS, 'MUST_NOT'],
    ['Nobody runs helm upgrade by hand against production.', 'MUST_NOT'],
    [BROWSERS, 'MUST_NOT'],
    ['Avoid long-lived branches in the mobile repository.', 'AVOID'],
    ['Prefer server-side rendering for marketing pages.', 'PREFER'],
    ['Every production pod declares CPU and memory requests.', 'MUST'],
  ])('%s → %s', (statement, polarity) => {
    expect(derivePredicates(statement)[0]!.polarity).toBe(polarity);
  });

  it('takes a ban’s actions from after the negation and quotes the sentence verbatim', () => {
    const [d] = derivePredicates('Nobody runs helm upgrade by hand against production.');
    expect(d!.actionTerms).toEqual(expect.arrayContaining(['run', 'upgrad']));
    expect(d!.subjectTerms).toEqual(expect.arrayContaining(['helm', 'production']));
    expect(d!.subjectTerms).not.toContain('nobody');
    expect(d!.quote).toBe('Nobody runs helm upgrade by hand against production.');
  });

  it('lends the previous subject to a pronoun sentence and keeps conditions apart', () => {
    const [, second] = derivePredicates(PII);
    expect(second!.subjectTerms).toEqual(expect.arrayContaining(['email', 'plaintext']));
    const [s] = derivePredicates(SCRIPTS_STATEMENT);
    expect(s!.conditionText).toBe('customers enter card details');
    expect(s!.subjectTerms).not.toContain('card');
  });

  it('skips empty input and sentences with no subject', () => {
    expect(derivePredicates('')).toEqual([]);
    expect(derivePredicates('Do not.')).toEqual([]);
  });
});

describe('wordStream', () => {
  it('keeps offsets into the original text, merges apostrophes and marks boundaries', () => {
    const s = wordStream("Don't add Café; ok");
    expect(s.map((t) => t.raw)).toEqual(['dont', 'add', 'cafe', ';', 'ok']);
    expect(s[2]).toMatchObject({ start: 10, end: 14 });
    expect(s[3]!.w).toBe('.');
  });
});
