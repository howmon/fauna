import crypto from 'node:crypto';

export function createPaperProvider(fetcher) {
  return {
    id: 'openalex',
    kind: 'papers',
    async search({ query, limit, domains, signal }) {
      const terms = query.trim();
      if (terms.length > 240 || /[\r\n]|https?:\/\/|@|(?:^|\s)(?:\/|[A-Za-z]:\\)/i.test(terms)) {
        throw new Error('Use short public research keywords, not URLs, paths or private context.');
      }
      const url = new URL('https://api.openalex.org/works');
      url.search = new URLSearchParams({ search: terms, per_page: String(Math.max(1, Math.min(10, Math.floor(limit)))),
        select: 'id,display_name,publication_date,doi,locations,is_retracted' });
      const response = await fetcher(url.href, { signal, allowedDomains: ['api.openalex.org'], maxBytes: 250_000 });
      if (response.status !== 200) throw new Error(`OpenAlex returned HTTP ${response.status}`);
      const { results } = JSON.parse(response.body);
      if (!Array.isArray(results)) throw new Error('Invalid OpenAlex works response');
      const sources = [];
      for (const work of results) {
        if (work?.is_retracted || !/^https:\/\/openalex\.org\/W\d+$/i.test(work?.id)
          || typeof work.display_name !== 'string' || !work.display_name.trim()) continue;
        const locations = (work.locations || []).slice(0, 12).map(item => item?.landing_page_url)
          .filter(value => typeof value === 'string' && value.length <= 2048)
          .map(value => value.replace(/^http:\/\/arxiv\.org\//, 'https://arxiv.org/'));
        const link = [...locations, work.doi, work.id].find(value => {
          if (!URL.canParse(value)) return false;
          const { protocol, hostname, username, password } = new URL(value);
          return protocol === 'https:' && !username && !password && (!domains?.length
            || domains.some(domain => hostname === domain || hostname.endsWith(`.${domain}`)));
        });
        if (!link) continue;
        sources.push({ sourceId: crypto.createHash('sha256').update(work.id).digest('hex').slice(0, 16),
          title: work.display_name.slice(0, 350), url: link, publisher: new URL(link).hostname,
          publishedAt: work.publication_date || null, provider: 'openalex', evidence: 'metadata',
          duplicateGroup: work.doi || work.id });
      }
      return sources;
    },
  };
}
