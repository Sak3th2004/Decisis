// Seeds the dev site with realistic decisions and work items. Idempotent: existing titles/summaries are skipped.
import { api, siteUrl } from './client';
import { SEED_LABEL, doc, issues, p, pages } from './content';

type SpaceList = { results: { id: string; key: string }[] };
type PageList = { results: { id: string; title: string }[] };
type Page = { id: string; _links: { webui: string } };
type Search = { issues: { key: string; fields: { summary: string } }[] };

async function seedPages() {
  const keys = [...new Set(pages.map((pg) => pg.space))];
  const spaces = await api<SpaceList>('GET', `/wiki/api/v2/spaces?keys=${keys.join(',')}`);
  const spaceId = new Map(spaces.results.map((s) => [s.key, s.id]));

  for (const pg of pages) {
    const id = spaceId.get(pg.space);
    if (!id) throw new Error(`Confluence space ${pg.space} not found`);
    const existing = await api<PageList>(
      'GET',
      `/wiki/api/v2/pages?space-id=${id}&title=${encodeURIComponent(pg.title)}&status=current`,
    );
    if (existing.results.length > 0) {
      console.log(`= page exists  ${pg.space} / ${pg.title}`);
      continue;
    }
    const created = await api<Page>('POST', '/wiki/api/v2/pages', {
      spaceId: id,
      status: 'current',
      title: pg.title,
      body: { representation: 'atlas_doc_format', value: JSON.stringify(pg.body) },
    });
    await api('POST', `/wiki/rest/api/content/${created.id}/label`, [{ prefix: 'global', name: SEED_LABEL }]);
    console.log(`+ page         ${pg.space} / ${pg.title}  ${siteUrl}/wiki${created._links.webui}`);
  }
}

async function seedIssues() {
  const found = await api<Search>('POST', '/rest/api/3/search/jql', {
    jql: `labels = "${SEED_LABEL}"`,
    fields: ['summary'],
    maxResults: 100,
  });
  const have = new Set(found.issues.map((i) => i.fields.summary));

  for (const it of issues) {
    if (have.has(it.summary)) {
      console.log(`= issue exists ${it.project} / ${it.summary}`);
      continue;
    }
    const created = await api<{ key: string }>('POST', '/rest/api/3/issue', {
      fields: {
        project: { key: it.project },
        issuetype: { name: 'Task' },
        summary: it.summary,
        description: doc(p(it.description)),
        labels: [SEED_LABEL],
      },
    });
    if (it.comment) await api('POST', `/rest/api/3/issue/${created.key}/comment`, { body: doc(p(it.comment)) });
    console.log(`+ issue        ${created.key} ${it.summary}`);
  }
}

await seedPages();
await seedIssues();
console.log('Seed complete.');
