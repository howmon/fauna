import { describe, expect, it, vi } from 'vitest';
import { extractReadableContent } from '../server/lib/research/content-extractor.js';
import { rankChunks } from '../server/lib/research/chunk-ranker.js';
import { parseFeed } from '../server/lib/research/news-feed-provider.js';
import { ResearchCache } from '../server/lib/research/research-cache.js';
import { createResearchService } from '../server/lib/research/research-service.js';
import { isPublicAddress, secureFetch } from '../server/lib/research/secure-fetcher.js';

describe('research security and extraction', () => {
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
