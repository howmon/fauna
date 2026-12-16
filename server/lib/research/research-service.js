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

  function sourceKey(sourceId, { principal = 'local', policyHash = 'default', scope = 'global' } = {}) {
    return researchCacheKey({ type: 'source', sourceId, principal, policyHash, scope });
  }

  function storeSource(source, context) {
    sources.set(sourceKey(source.sourceId, context), source);
  }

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
          storeSource(source, { principal, policyHash, scope });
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
      const key = researchCacheKey({ type: 'fetch-raw', url, freshness, principal, policyHash, scope });
      const outcome = await cache.coalesce(key, async operationSignal => {
        const response = await fetcher(url, { signal: operationSignal, maxBytes: 1_500_000 });
        const extracted = extractReadableContent(response.body, { contentType: response.headers['content-type'] || '', url: response.finalUrl });
        const value = { url: response.finalUrl, title: extracted.title, text: extracted.text, fetchedAt: new Date().toISOString() };
        cache.set(key, value, ttlFor(freshness));
        return value;
      }, { signal });
      const sourceId = crypto.createHash('sha256').update(outcome.value.url).digest('hex').slice(0, 16);
      const value = {
        sourceId,
        url: outcome.value.url,
        title: outcome.value.title,
        fetchedAt: outcome.value.fetchedAt,
        chunks: rankChunks(chunkText(outcome.value.text), query, { limit: maxChunksPerUrl }),
        cache: outcome.cache,
      };
      storeSource({ sourceId, url: value.url, title: value.title, publisher: new URL(value.url).hostname, fetchedAt: value.fetchedAt }, { principal, policyHash, scope });
      return value;
    }));
    const fulfilled = results.filter(result => result.status === 'fulfilled').length;
    return {
      status: fulfilled === results.length ? 'ok' : fulfilled ? 'partial' : 'unavailable',
      results: results.map((result, index) => result.status === 'fulfilled' ? result.value : { url: bounded[index], error: result.reason?.message || String(result.reason) }),
    };
  }

  function getSources(sourceIds, context = {}) {
    return (sourceIds || []).flatMap(id => {
      const key = sourceKey(id, context);
      return sources.has(key) ? [sources.get(key)] : [];
    });
  }

  return { search, fetchWeb, getSources, cache };
}
