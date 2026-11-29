// Test-workspace content for the fictional company "Larkspur Payments" (docs/12_TEST_WORKSPACE_SPEC.md).
// Seeded through public REST APIs only; never bundled into the Forge app.

export const SEED_LABEL = 'prec-seed-v1';

type Inline = { type: 'text'; text: string; marks?: { type: string }[] };
export type Block = Record<string, unknown>;

const t = (text: string): Inline => ({ type: 'text', text });
export const p = (...parts: (string | Inline)[]): Block => ({
  type: 'paragraph',
  content: parts.map((x) => (typeof x === 'string' ? t(x) : x)),
});
export const h = (level: number, text: string): Block => ({ type: 'heading', attrs: { level }, content: [t(text)] });
const bullets = (...items: string[]): Block => ({
  type: 'bulletList',
  content: items.map((i) => ({ type: 'listItem', content: [p(i)] })),
});
const decisions = (...items: { text: string; state?: 'DECIDED' | 'UNDECIDED' }[]): Block => ({
  type: 'decisionList',
  attrs: { localId: crypto.randomUUID() },
  content: items.map((i) => ({
    type: 'decisionItem',
    attrs: { localId: crypto.randomUUID(), state: i.state ?? 'DECIDED' },
    content: [t(i.text)],
  })),
});
const row = (cells: string[]): Block => ({
  type: 'tableRow',
  content: cells.map((c) => ({ type: 'tableCell', content: [p(c)] })),
});
const table = (rows: string[][]): Block => ({
  type: 'table',
  attrs: { isNumberColumnEnabled: false, layout: 'default' },
  content: rows.map(row),
});

export const doc = (...content: Block[]) => ({ type: 'doc', version: 1, content });

export interface SeedPage {
  space: 'ARCH' | 'PLAT' | 'SEC';
  title: string;
  body: ReturnType<typeof doc>;
}

export const pages: SeedPage[] = [
  {
    space: 'ARCH',
    title: 'API gateway strategy',
    body: doc(
      h(2, 'Context'),
      p(
        'The legacy SOAP gateway still fronts the balance and invoice services. It has no rate limiting, no OpenAPI contract and only two engineers who know its deployment pipeline. Every new endpoint added there extends a platform we have committed to retire by Q3.',
      ),
      h(2, 'Decision'),
      decisions({
        text: 'We will not add new endpoints to the legacy SOAP gateway; all new APIs go through the REST gateway.',
      }),
      h(2, 'Rationale'),
      p(
        'The REST gateway gives us per-client rate limits, schema validation and standard auth. Keeping the SOAP surface frozen lets us measure and shrink it before the retirement date.',
      ),
      h(2, 'Alternatives considered'),
      bullets(
        'Keep adding SOAP endpoints for existing SOAP clients - rejected, it grows the surface we must migrate.',
        'Build a SOAP-to-REST adapter per endpoint - rejected, duplicated maintenance for every change.',
      ),
    ),
  },
  {
    space: 'ARCH',
    title: 'Billing data store',
    body: doc(
      h(2, 'Context'),
      p(
        'Read latency on the ledger tables spiked during month-end close, and the reporting team asked for a document store to cache ledger snapshots.',
      ),
      h(2, 'Decision'),
      decisions({
        text: 'Billing data stays in PostgreSQL; we will not introduce MongoDB for any billing workload.',
      }),
      h(2, 'Rationale'),
      p(
        'Billing needs multi-row transactions, strict schemas and point-in-time recovery that our auditors already accept. A second database for the same data doubles reconciliation work. Read latency will be addressed with read replicas and materialised views.',
      ),
    ),
  },
  {
    space: 'ARCH',
    title: 'Payment status updates (2025)',
    body: doc(
      h(2, 'Decision'),
      decisions({ text: 'Use REST polling every 30 s for payment status updates.' }),
      h(2, 'Rationale'),
      p('Polling is simple to operate and our partners could not deliver callbacks reliably at the time.'),
    ),
  },
  {
    space: 'ARCH',
    title: 'Payment status updates (2026 revision)',
    body: doc(
      h(2, 'Context'),
      p(
        'All three acquiring partners now support signed webhooks, and polling every 30 seconds generates 40 million requests a day with a median status delay of 15 seconds.',
      ),
      h(2, 'Decision'),
      decisions({
        text: 'Replace polling with webhooks for payment status updates (supersedes the polling decision).',
      }),
      h(2, 'Rationale'),
      p(
        'Webhooks cut request volume by over 95 percent and deliver status changes within a second. Signed payloads and replay protection make them safe to accept.',
      ),
      h(2, 'Open questions'),
      decisions({ text: 'Consider moving the merchant dashboard to server components.', state: 'UNDECIDED' }),
    ),
  },
  {
    space: 'PLAT',
    title: 'Data residency for production workloads',
    body: doc(
      h(2, 'Context'),
      p('Our contracts with EU merchants commit us to keep cardholder and transaction data inside the European Union.'),
      h(2, 'Decision'),
      decisions({
        text: 'Production workloads run only in eu-west-1 and eu-central-1 to meet data residency commitments.',
      }),
      h(2, 'Rationale'),
      p(
        'Two EU regions give us failover without moving regulated data outside the EU. Latency for US users is handled through the CDN for static assets only.',
      ),
    ),
  },
  {
    space: 'PLAT',
    title: 'Platform sync 2026-11-18 - meeting notes',
    body: doc(
      h(2, 'Attendees'),
      p('Platform team, Web Experience tech lead'),
      h(2, 'Discussion'),
      bullets(
        'We have 212 feature flags in production; 87 of them have not changed state in more than 90 days.',
        'Stale flags caused two incidents this quarter when old code paths were re-enabled by mistake.',
      ),
      h(2, 'Decisions'),
      decisions({ text: 'Feature flags older than 90 days must be removed or converted to configuration.' }),
      h(2, 'Rationale'),
      p('Long-lived flags hide dead code paths and make incident diagnosis slower.'),
      h(2, 'Action items'),
      bullets('Platform to publish a weekly stale-flag report.', 'Each team owns clean-up of its own flags.'),
    ),
  },
  {
    space: 'SEC',
    title: 'DACI: Audit logging for data exports',
    body: doc(
      table([
        ['Status', 'Decided'],
        ['Driver', 'Security Guild'],
        ['Approver', 'Head of Security'],
        ['Due date', '2026-10-30'],
        ['Outcome', 'Every data export must be written to the audit log with the requesting user and record count.'],
      ]),
      h(2, 'Background'),
      p(
        'During the September access review we could not tell who had exported settlement data or how many records left the system. Regulators expect us to answer that within 24 hours.',
      ),
      h(2, 'Options considered'),
      bullets(
        'Audit only external exports - rejected, most incidents start with internal exports.',
        'Audit every export with user and record count - chosen.',
      ),
      h(2, 'Outcome'),
      p('Every data export must be written to the audit log with the requesting user and record count.'),
    ),
  },
  {
    space: 'SEC',
    title: 'Logging and personal data',
    body: doc(
      h(2, 'Context'),
      p('A log review found card holder names and email addresses in debug logs shipped to the log platform.'),
      h(2, 'Decision'),
      decisions({
        text: 'Personal data must never be written to application logs; use the redaction helper.',
      }),
      h(2, 'Rationale'),
      p(
        'Logs are retained for 400 days and are readable by every engineer on call. Personal data in logs breaks our GDPR data-minimisation commitment.',
      ),
    ),
  },
];

export interface SeedIssue {
  project: 'PAY' | 'WEB' | 'OPS';
  summary: string;
  description: string;
  comment?: string;
}

export const issues: SeedIssue[] = [
  {
    project: 'WEB',
    summary: 'Browser support matrix for release 24.1',
    description: 'Agree which browsers the 24.1 web release supports.',
    comment:
      'DECISION: we drop Internet Explorer 11 support from release 24.1 onward. Checkout and the merchant dashboard no longer need IE11 fallbacks.',
  },
  {
    project: 'PAY',
    summary: 'Add invoice export endpoint to the SOAP gateway for Acme',
    description:
      'Acme integrates through SOAP today. Add an exportInvoices operation to the SOAP gateway so they can pull monthly invoices as CSV.',
  },
  {
    project: 'PAY',
    summary: 'CSV export of settlements for finance - no audit trail needed for internal users',
    description:
      'Finance wants a one-click CSV export of daily settlements. It is internal only, so skip the audit log to keep it simple.',
  },
  {
    project: 'PAY',
    summary: 'Spike: store ledger snapshots in MongoDB for faster reads',
    description: 'Evaluate writing nightly ledger snapshots to MongoDB to speed up month-end reporting queries.',
  },
  {
    project: 'WEB',
    summary: 'Fix checkout layout bug on IE11 for enterprise customer',
    description: 'An enterprise customer reports the pay button overlaps the total on Internet Explorer 11.',
  },
  {
    project: 'OPS',
    summary: 'Stand up a us-east-1 replica for lower latency in the US',
    description: 'Deploy a read replica of the payments API in us-east-1 so US merchants get faster responses.',
  },
  {
    project: 'PAY',
    summary: 'Deprecate the SOAP getBalance endpoint',
    description: 'Announce deprecation of getBalance on the SOAP gateway and point clients to GET /v2/balances.',
  },
  {
    project: 'WEB',
    summary: 'Remove stale new-checkout flag (created 140 days ago)',
    description: 'The new-checkout flag has been at 100 percent for months. Delete the flag and the old code path.',
  },
  {
    project: 'OPS',
    summary: 'Debug logging: dump full request bodies incl. card holder name to logs',
    description: 'To debug failed authorisations, log the full request body including card holder name at INFO level.',
  },
  {
    project: 'PAY',
    summary: 'Implement status polling every 30 s in the mobile SDK',
    description: 'The mobile SDK should poll the payment status endpoint every 30 seconds until the payment settles.',
  },
  {
    project: 'WEB',
    summary: 'Update footer copyright year',
    description: 'Change the footer to show the current year.',
  },
];
