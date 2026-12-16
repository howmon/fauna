import crypto from 'node:crypto';
import { secureFetch } from './secure-fetcher.js';

function decode(value) {
  return String(value || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

function element(item, name) {
  return item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'))?.[1] || '';
}

export function parseFeed(xml, { provider = 'news-feed' } = {}) {
  const items = String(xml || '').match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) || [];
  return items.map(item => {
    const title = decode(element(item, 'title'));
    const rawLink = decode(element(item, 'link')) || item.match(/<link[^>]+href=["']([^"']+)/i)?.[1] || '';
    const publishedAt = decode(element(item, 'pubDate') || element(item, 'published') || element(item, 'updated')) || null;
    const publisher = decode(element(item, 'source')) || (() => { try { return new URL(rawLink).hostname; } catch (_) { return provider; } })();
    return {
      sourceId: crypto.createHash('sha256').update(`${title}|${rawLink}`).digest('hex').slice(0, 16),
      title,
      url: rawLink,
      publisher,
      publishedAt,
      discoveredAt: new Date().toISOString(),
      snippet: decode(element(item, 'description') || element(item, 'summary')).slice(0, 500),
      provider,
      freshness: 'provider',
      duplicateGroup: crypto.createHash('sha256').update(title.toLowerCase().replace(/\W+/g, ' ').trim()).digest('hex').slice(0, 12),
    };
  }).filter(item => item.title && /^https?:\/\//i.test(item.url));
}

export function createNewsFeedProvider({ fetcher = secureFetch } = {}) {
  return {
    id: 'google-news-rss',
    async search({ query, limit = 10, signal }) {
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
      const result = await fetcher(url, { signal, maxBytes: 750_000 });
      return parseFeed(result.body, { provider: this.id }).slice(0, limit);
    },
  };
}
