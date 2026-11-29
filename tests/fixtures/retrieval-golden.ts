// Golden retrieval set: hand-written engineering decisions and the work-item / question text that should find
// them. Test-only data; never imported by src/.
import type { GuardPredicate } from '../../src/contracts';

export interface GoldenDecision {
  key: string;
  title: string;
  statement: string;
  rationale: string | null;
  predicates: Pick<GuardPredicate, 'subject' | 'subjectTerms' | 'actionTerms'>[];
}

const p = (subject: string, subjectTerms: string[], actionTerms: string[]) => ({ subject, subjectTerms, actionTerms });

export const GOLDEN_DECISIONS: GoldenDecision[] = [
  {
    key: 'soap',
    title: 'Retire the legacy SOAP gateway',
    statement:
      'No new endpoints or integrations will be added to the legacy SOAP gateway; new partner APIs go through the REST v2 gateway.',
    rationale: 'The SOAP stack is out of vendor support and costs two engineers a quarter to keep patched.',
    predicates: [p('legacy SOAP gateway', ['soap', 'wsdl', 'xml-rpc'], ['add', 'endpoint', 'integrate', 'extend'])],
  },
  {
    key: 'postgres',
    title: 'PostgreSQL is the default relational database',
    statement: 'New services use managed PostgreSQL 16; MySQL is only kept for the existing billing ledger.',
    rationale: 'One engine means one backup, upgrade and on-call playbook.',
    predicates: [p('MySQL', ['mysql', 'mariadb'], ['provision', 'create', 'adopt'])],
  },
  {
    key: 'ie11',
    title: 'Drop Internet Explorer 11 support',
    statement: 'The web app no longer supports IE11; polyfills for IE11 are removed from the bundle.',
    rationale: 'IE11 traffic is below 0.2% and the polyfills add 90 KB.',
    predicates: [p('IE11', ['ie11', 'internet explorer'], ['support', 'polyfill', 'fix'])],
  },
  {
    key: 'oauth',
    title: 'OAuth2 client credentials for service-to-service auth',
    statement:
      'Internal services authenticate to each other with OAuth2 client credentials; shared static API keys are not allowed.',
    rationale: 'Static keys leaked twice last year and cannot be rotated without downtime.',
    predicates: [p('static API keys', ['api key', 'shared secret', 'static token'], ['use', 'issue', 'embed'])],
  },
  {
    key: 'region',
    title: 'Customer data stays in eu-west-1',
    statement: 'Personal data of EU customers is stored and processed only in the eu-west-1 region.',
    rationale: 'Contractual data residency commitments with enterprise customers.',
    predicates: [
      p(
        'EU personal data outside eu-west-1',
        ['us-east-1', 'replication', 'cross-region'],
        ['store', 'replicate', 'copy'],
      ),
    ],
  },
  {
    key: 'feature-flags',
    title: 'Feature flags through the flag service only',
    statement:
      'Feature toggles are managed in the central feature flag service, not with environment variables or config files.',
    rationale: 'Flags in env vars could not be changed without a redeploy during the March incident.',
    predicates: [p('environment variable feature toggles', ['env var', 'config flag'], ['add', 'toggle'])],
  },
  {
    key: 'graphql',
    title: 'GraphQL federation for the public API',
    statement: 'The public customer API is exposed through the federated GraphQL gateway; teams publish subgraphs.',
    rationale: null,
    predicates: [p('public REST endpoints', ['rest', 'openapi'], ['expose', 'publish'])],
  },
  {
    key: 'kafka',
    title: 'Kafka for asynchronous domain events',
    statement:
      'Domain events between services are published to Kafka topics; RabbitMQ is not used for new event flows.',
    rationale: 'Replay and retention are needed for the analytics pipeline.',
    predicates: [p('RabbitMQ', ['rabbitmq', 'amqp'], ['publish', 'consume', 'add'])],
  },
  {
    key: 'retries',
    title: 'Retry with exponential backoff and jitter',
    statement: 'Clients retry transient failures at most three times with exponential backoff and full jitter.',
    rationale: 'Synchronized retries amplified the payments outage.',
    predicates: [p('unbounded retries', ['retry loop', 'infinite retry'], ['retry'])],
  },
  {
    key: 'cache-ttl',
    title: 'Tenant configuration cache TTL is five minutes',
    statement: 'Tenant configuration is cached in Redis for 5 minutes; caching it longer is not allowed.',
    rationale: 'Admins expect permission changes to apply within minutes.',
    predicates: [p('tenant config cache', ['redis', 'cache', 'ttl'], ['cache', 'extend'])],
  },
  {
    key: 'monorepo',
    title: 'Frontend lives in the monorepo',
    statement: 'All frontend packages are developed in the web monorepo with shared lint and build tooling.',
    rationale: null,
    predicates: [p('separate frontend repository', ['new repo', 'polyrepo'], ['create', 'split'])],
  },
  {
    key: 'logging',
    title: 'Structured JSON logging without PII',
    statement: 'Services log structured JSON; email addresses, names and tokens must not be written to logs.',
    rationale: 'Log retention is 13 months and logs are searchable by all engineers.',
    predicates: [p('PII in logs', ['email', 'token', 'personal data'], ['log', 'print', 'write'])],
  },
  {
    key: 'k8s',
    title: 'Kubernetes for stateless workloads',
    statement:
      'Stateless services run on the shared Kubernetes clusters; new EC2 instances for app servers are not provisioned.',
    rationale: 'Patch and capacity management is centralised in the platform team.',
    predicates: [p('EC2 app servers', ['ec2', 'vm', 'virtual machine'], ['provision', 'launch'])],
  },
  {
    key: 'pagination',
    title: 'Cursor pagination for list endpoints',
    statement:
      'List endpoints use opaque cursor pagination with a page size limit of 100; offset pagination is deprecated.',
    rationale: 'Offset queries timed out on the audit table.',
    predicates: [p('offset pagination', ['offset', 'page number'], ['add', 'implement'])],
  },
  {
    key: 'secrets',
    title: 'Secrets in the vault',
    statement:
      'Credentials and certificates are stored in the secrets vault and injected at runtime, never committed to git.',
    rationale: null,
    predicates: [p('committed secrets', ['.env', 'credentials file', 'password'], ['commit', 'store'])],
  },
  {
    key: 'timezones',
    title: 'Store timestamps in UTC',
    statement: 'Timestamps are stored and exchanged in UTC ISO-8601; conversion to local time happens only in the UI.',
    rationale: 'Daylight saving bugs corrupted the billing cut-off twice.',
    predicates: [p('local time storage', ['local time', 'timezone offset'], ['store', 'persist'])],
  },
  {
    key: 'mobile',
    title: 'React Native for the mobile apps',
    statement: 'Mobile apps are built with React Native; separate native Swift and Kotlin codebases are not started.',
    rationale: 'One mobile team of five cannot staff two native stacks.',
    predicates: [p('native mobile codebase', ['swift', 'kotlin', 'swiftui'], ['build', 'start', 'rewrite'])],
  },
  {
    key: 'deps',
    title: 'Dependency updates weekly via Renovate',
    statement: 'Third-party dependency upgrades are batched weekly by Renovate and merged after green CI.',
    rationale: null,
    predicates: [p('manual dependency bumps', ['npm update', 'version bump'], ['upgrade', 'bump'])],
  },
  {
    key: 'a11y',
    title: 'WCAG 2.1 AA for all customer-facing UI',
    statement:
      'Customer-facing screens meet WCAG 2.1 AA: keyboard navigation, focus states and colour contrast are release criteria.',
    rationale: 'Public sector contracts require it.',
    predicates: [p('inaccessible UI', ['contrast', 'keyboard trap', 'focus'], ['ship', 'release'])],
  },
  {
    key: 'search',
    title: 'OpenSearch for full-text product search',
    statement:
      'Product catalogue search uses the managed OpenSearch cluster; SQL LIKE queries are not used for search.',
    rationale: 'LIKE scans caused p99 latencies above 3 seconds.',
    predicates: [p('SQL LIKE search', ['like query', 'full table scan'], ['search', 'query'])],
  },
];

/** [query text, key of the decision that must rank in the top 3] */
export const GOLDEN_QUERIES: [string, string][] = [
  ['Add a new WSDL endpoint to the SOAP gateway for the Acme partner', 'soap'],
  ['Expose invoice lookup over SOAP for a legacy client', 'soap'],
  ['Provision a MySQL database for the new notifications service', 'postgres'],
  ['Fix layout bug in Internet Explorer 11 on the checkout page', 'ie11'],
  ['Add IE11 polyfill for Array.prototype.includes', 'ie11'],
  ['Use a shared static API key between the billing and ledger services', 'oauth'],
  ['Set up cross-region replication of the customers table to us-east-1', 'region'],
  ['Add an env var toggle to enable the new onboarding flow', 'feature-flags'],
  ['Publish a REST endpoint for orders in the public API', 'graphql'],
  ['Consume order events from RabbitMQ in the shipping service', 'kafka'],
  ['Retry failed webhook deliveries in an infinite loop until they succeed', 'retries'],
  ['Increase the Redis cache TTL for tenant config to one hour', 'cache-ttl'],
  ['Create a separate repository for the admin frontend', 'monorepo'],
  ['Log the user email and access token when login fails', 'logging'],
  ['Launch two EC2 instances to host the reporting app server', 'k8s'],
  ['Implement offset pagination with page numbers on the audit log endpoint', 'pagination'],
  ['Commit the .env file with database credentials so CI can read it', 'secrets'],
  ['Store appointment times in the clinic local time zone', 'timezones'],
  ['Start a native Swift rewrite of the iOS app', 'mobile'],
  ['Bump all npm dependencies manually before the release', 'deps'],
  ['Ship the new pricing page even though colour contrast fails', 'a11y'],
  ['Implement product search with SQL LIKE queries on the catalogue table', 'search'],
];
