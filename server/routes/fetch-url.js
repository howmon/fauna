// /api/fetch-url — server-side URL content fetcher with SSRF guard.
//
// Used by the chat UI / agents to pull readable text or JSON from an
// external URL. Blocks loopback, link-local and private (RFC1918) ranges
// and enforces http(s) only.

import { createResearchService } from '../lib/research/research-service.js';

export function registerFetchUrlRoutes(app, { researchService = createResearchService() } = {}) {
  app.post('/api/fetch-url', async (req, res) => {
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'URL required' });

    try {
      const fetched = await researchService.fetchWeb({ urls: [url], query: req.body?.query || '', maxChunksPerUrl: 20, freshness: req.body?.freshness || 'recent' });
      const result = fetched.results[0];
      if (!result || result.error) throw new Error(result?.error || 'Fetch failed');
      const content = result.chunks.map(chunk => chunk.text).join('\n\n').slice(0, 20000);
      res.json({ url: result.url, title: result.title, content, chars: content.length, sourceId: result.sourceId, fetchedAt: result.fetchedAt });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
}
