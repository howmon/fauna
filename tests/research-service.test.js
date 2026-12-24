import { describe, expect, it, vi } from 'vitest';
import https from 'node:https';
import { extractReadableContent } from '../server/lib/research/content-extractor.js';
import { rankChunks } from '../server/lib/research/chunk-ranker.js';
import { parseFeed } from '../server/lib/research/news-feed-provider.js';
import { ResearchCache } from '../server/lib/research/research-cache.js';
import { createResearchService } from '../server/lib/research/research-service.js';
import { isPublicAddress, secureFetch } from '../server/lib/research/secure-fetcher.js';

describe('research security and extraction', () => {
  it('returns the validated address in both supported Node lookup shapes', async () => {
    const pinned = { address: '8.8.8.8', family: 4 };
    const request = vi.spyOn(https, 'request').mockImplementation((_url, options) => {
      const callback = vi.fn();
      options.lookup('example.org', { all: true }, callback);
      expect(callback).toHaveBeenCalledWith(null, [pinned]);
      options.lookup('example.org', {}, callback);
      expect(callback).toHaveBeenLastCalledWith(null, pinned.address, pinned.family);
      throw new Error('lookup checked');
    });
    try {
      await expect(secureFetch('https://example.org', { lookup: async () => [pinned] })).rejects.toThrow('lookup checked');
    } finally { request.mockRestore(); }
  });
  it('rejects private and metadata-style addresses', () => {
    expect(isPublicAddress('127.0.0.1')).toBe(false);
    expect(isPublicAddress('10.2.3.4')).toBe(false);
    expect(isPublicAddress('169.254.169.254')).toBe(false);
    expect(isPublicAddress('8.8.8.8')).toBe(true);
  });

  it('blocks a hostname resolving to a private address before connecting', async () => {
    await expect(secureFetch('https://example.test', {
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    })).rejects.toThrow(/private or unavailable/);
  });

  it('extracts readable text and ranks query-relevant chunks', () => {
    const extracted = extractReadableContent('<title>Report</title><nav>menu</nav><article>Alpha launch details</article><script>bad()</script>', { url: 'https://example.com' });
    expect(extracted).toEqual({ title: 'Report', text: 'Alpha launch details' });
    expect(rankChunks(['unrelated', 'alpha launch details'], 'alpha launch', { limit: 1 })[0].text).toBe('alpha launch details');
  });

  it('normalizes and deduplicates feed records', () => {
    const items = parseFeed('<rss><channel><item><title>Alpha</title><link>https://example.com/a</link><pubDate>today</pubDate><description>Summary</description></item></channel></rss>');
    expect(items[0]).toMatchObject({ title: 'Alpha', url: 'https://example.com/a', publishedAt: 'today' });
  });
});

describe('research service', () => {
  it('bounds paper discovery, removes retractions and duplicates, and keeps source lookup scoped', async () => {
    const work = { id: 'https://openalex.org/W123', display_name: 'Test selection',
      locations: [{ landing_page_url: 'https://example.org/a' }, { landing_page_url: 'http://arxiv.org/abs/1234.5678' }] };
    const fetcher = vi.fn(async () => ({ status: 200, body: JSON.stringify({ results: [
      work, work, { ...work, id: 'https://openalex.org/W456', is_retracted: true },
    ] }) }));
    const service = createResearchService({ fetcher });
    const query = { query: 'test selection', kind: 'papers', domains: ['arxiv.org'], limit: 200, scope: 'one' };
    const result = await service.search(query);
    expect(result.sources).toMatchObject([{ evidence: 'metadata', url: 'https://arxiv.org/abs/1234.5678' }]);
    expect(new URL(fetcher.mock.calls[0][0]).searchParams.get('per_page')).toBe('10');
    const ids = [result.sources[0].sourceId];
    expect(service.getSources(ids, { scope: 'two' })).toEqual([]);
    expect(service.getSources(ids, { scope: 'one' })).toEqual(result.sources);
    await service.search(query);
    await expect(service.search({ ...query, query: '/private/workspace/code' })).resolves.toMatchObject({ status: 'unavailable' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reports paper rate limits and access failures without retrying or treating error pages as evidence', async () => {
    const fetcher = vi.fn(async () => ({ status: 429, body: 'limited' }));
    const service = createResearchService({ fetcher });
    await expect(service.search({ query: 'compilers', kind: 'papers' })).resolves.toMatchObject({ status: 'unavailable', sources: [] });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(service.fetchWeb({ urls: ['https://example.org/paper'] })).resolves.toMatchObject({ status: 'unavailable' });
  });
  it('performs one bounded batch fetch and preserves source provenance', async () => {
    const fetcher = vi.fn(async url => ({
      finalUrl: url,
      body: '<title>Alpha</title><article>Alpha launch happened today with verified details.</article>',
      headers: { 'content-type': 'text/html' },
    }));
    const service = createResearchService({ fetcher, providers: [] });
    const result = await service.fetchWeb({ urls: ['https://example.com/a', 'https://example.com/a'], query: 'alpha launch' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.results[0]).toMatchObject({ title: 'Alpha', url: 'https://example.com/a' });
    expect(result.results[0].chunks[0].text).toContain('Alpha launch');
    expect(service.getSources([result.results[0].sourceId])).toHaveLength(1);
  });

  it('does not abort shared work until the final subscriber leaves', async () => {
    const cache = new ResearchCache();
    let resolve;
    const operation = vi.fn(signal => new Promise(done => { resolve = () => done(signal.aborted ? 'aborted' : 'ok'); }));
    const first = new AbortController();
    const second = new AbortController();
    const a = cache.coalesce('same', operation, { signal: first.signal });
    const b = cache.coalesce('same', operation, { signal: second.signal });
    const firstExpectation = expect(a).rejects.toBeTruthy();
    await Promise.resolve();
    first.abort();
    resolve();
    await firstExpectation;
    await expect(b).resolves.toMatchObject({ value: 'ok' });
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('does not let an abandoned flight poison a later subscriber', async () => {
    const cache = new ResearchCache();
    const controller = new AbortController();
    const abandoned = cache.coalesce('same', () => new Promise(() => {}), { signal: controller.signal });
    controller.abort(new Error('cancel first'));
    await expect(abandoned).rejects.toThrow('cancel first');
    await expect(cache.coalesce('same', async () => 'fresh')).resolves.toMatchObject({ value: 'fresh' });
  });

  it('coalesces page downloads across ranking options and scopes provenance', async () => {
    let release;
    const fetcher = vi.fn(url => new Promise(resolve => {
      release = () => resolve({
        finalUrl: url,
        body: '<article>Alpha report. Beta analysis.</article>',
        headers: { 'content-type': 'text/html' },
      });
    }));
    const service = createResearchService({ fetcher, providers: [] });
    const alpha = service.fetchWeb({ urls: ['https://example.com/report'], query: 'alpha', scope: { projectId: 'a' } });
    const beta = service.fetchWeb({ urls: ['https://example.com/report'], query: 'beta', maxChunksPerUrl: 1, scope: { projectId: 'a' } });
    await Promise.resolve();
    release();
    const [alphaResult, betaResult] = await Promise.all([alpha, beta]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const sourceId = alphaResult.results[0].sourceId;
    expect(betaResult.results[0].sourceId).toBe(sourceId);
    expect(service.getSources([sourceId], { scope: { projectId: 'a' } })).toHaveLength(1);
    expect(service.getSources([sourceId], { scope: { projectId: 'b' } })).toHaveLength(0);
  });

  it('labels provider outages and mixed fetch results', async () => {
    const provider = { id: 'offline', kind: 'news', search: vi.fn(async () => { throw new Error('provider offline'); }) };
    const fetcher = vi.fn(async url => {
      if (url.endsWith('/bad')) throw new Error('page unavailable');
      return { finalUrl: url, body: '<article>Available report content.</article>', headers: { 'content-type': 'text/html' } };
    });
    const service = createResearchService({ fetcher, providers: [provider] });
    await expect(service.search({ query: 'report' })).resolves.toMatchObject({ status: 'unavailable', reason: 'provider offline', sources: [] });
    await expect(service.fetchWeb({
      urls: ['https://example.com/good', 'https://example.com/bad'], query: 'report',
    })).resolves.toMatchObject({ status: 'partial', results: [{ url: 'https://example.com/good' }, { url: 'https://example.com/bad', error: 'page unavailable' }] });
  });

  it('propagates search cancellation instead of reporting provider unavailability', async () => {
    const provider = { id: 'slow', kind: 'news', search: vi.fn((_options) => new Promise(() => {})) };
    const service = createResearchService({ providers: [provider] });
    const controller = new AbortController();
    const pending = service.search({ query: 'report', signal: controller.signal });
    controller.abort(new Error('cancelled by caller'));
    await expect(pending).rejects.toThrow('cancelled by caller');
  });
});
