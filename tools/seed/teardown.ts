// Removes everything the seeder created (identified by the seed label).
import { api } from './client';
import { SEED_LABEL } from './content';

type Cql = { results: { content: { id: string; title: string } }[] };
type Search = { issues: { key: string }[] };

const pages = await api<Cql>(
  'GET',
  `/wiki/rest/api/search?cql=${encodeURIComponent(`label = "${SEED_LABEL}"`)}&limit=100`,
);
for (const r of pages.results) {
  await api('DELETE', `/wiki/api/v2/pages/${r.content.id}`);
  console.log(`- page  ${r.content.title}`);
}

const issues = await api<Search>('POST', '/rest/api/3/search/jql', {
  jql: `labels = "${SEED_LABEL}"`,
  fields: ['key'],
  maxResults: 100,
});
for (const i of issues.issues) {
  await api('DELETE', `/rest/api/3/issue/${i.key}`);
  console.log(`- issue ${i.key}`);
}
console.log('Teardown complete.');
