import crypto from 'node:crypto';
import { extractReadableContent } from './content-extractor.js';
import { chunkText, rankChunks } from './chunk-ranker.js';
import { createNewsFeedProvider } from './news-feed-provider.js';
import { ResearchCache, researchCacheKey } from './research-cache.js';
import { secureFetch } from './secure-fetcher.js';

function ttlFor(freshness) {
  if (freshness === 'live') return 60_000;
  if (freshness === 'today') return 5 * 60_000;
  if (freshness === 'recent') return 30 * 60_000;
  return 60 * 60_000;
}

export function createResearchService({ fetcher = secureFetch, providers = null, cache = new ResearchCache() } = {}) {
  const providerList = providers || [createNewsFeedProvider({ fetcher })];
  const sources = new Map();

  async function search({ query, freshness = 'recent', limit = 10, domains = null, kind = 'news', signal = null, principal = 'local', policyHash = 'default', scope = 'global' }) {
    if (!query?.trim()) throw new Error('Research query is required');
    const provider = kind === 'news' ? providerList[0] : providerList.find(item => item.kind === kind);
    if (!provider) return { status: 'unavailable', reason: `No ${kind} search provider is configured`, sources: [] };
    const key = researchCacheKey({ type: 'search', provider: provider.id, query, freshness, limit, domains, principal, policyHash, scope });
    try {
      const result = await cache.coalesce(key, async operationSignal => {
        const found = await provider.search({ query, freshness, limit, domains, signal: operationSignal });
        const deduped = [];
        const seen = new Set();
        for (const source of found) {
          const duplicate = source.duplicateGroup || source.url;
          if (seen.has(duplicate)) continue;
          seen.add(duplicate);
          sources.set(source.sourceId, source);
          deduped.push(source);
          if (deduped.length >= limit) break;
        }
        cache.set(key, deduped, ttlFor(freshness));
        return deduped;
      }, { signal });
      return { status: 'ok', sources: result.value, cache: result.cache, missReason: result.missReason || null };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { status: 'unavailable', reason: error?.message || String(error), sources: [] };
    }
  }

  async function fetchWeb({ urls, query = '', maxChunksPerUrl = 4, freshness = 'recent', signal = null, principal = 'local', policyHash = 'default', scope = 'global' }) {
    if (!Array.isArray(urls) || !urls.length) throw new Error('At least one URL is required');
    const bounded = [...new Set(urls)].slice(0, 12);
    const results = await Promise.allSettled(bounded.map(async url => {
      const key = researchCacheKey({ type: 'fetch', url, query, maxChunksPerUrl, freshness, principal, policyHash, scope });
      const outcome = await cache.coalesce(key, async operationSignal => {
        const response = await fetcher(url, { signal: operationSignal, maxBytes: 1_500_000 });
        const extracted = extractReadableContent(response.body, { contentType: response.headers['content-type'] || '', url: response.finalUrl });
        const sourceId = crypto.createHash('sha256').update(response.finalUrl).digest('hex').slice(0, 16);
        const chunks = rankChunks(chunkText(extracted.text), query, { limit: maxChunksPerUrl });
        const value = { sourceId, url: response.finalUrl, title: extracted.title, fetchedAt: new Date().toISOString(), chunks };
        sources.set(sourceId, { sourceId, url: response.finalUrl, title: extracted.title, publisher: new URL(response.finalUrl).hostname, fetchedAt: value.fetchedAt });
        cache.set(key, value, ttlFor(freshness));
        return value;
      }, { signal });
      return { ...outcome.value, cache: outcome.cache };
    }));
    const fulfilled = results.filter(result => result.status === 'fulfilled').length;
    return {
      status: fulfilled === results.length ? 'ok' : fulfilled ? 'partial' : 'unavailable',
      results: results.map((result, index) => result.status === 'fulfilled' ? result.value : { url: bounded[index], error: result.reason?.message || String(result.reason) }),
    };
  }

  function getSources(sourceIds) {
    return (sourceIds || []).flatMap(id => sources.has(id) ? [sources.get(id)] : []);
  }

  return { search, fetchWeb, getSources, cache };
}
