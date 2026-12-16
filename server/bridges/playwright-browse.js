// Legacy /api/browse adapter. Browser ownership, profile isolation, logging,
// fallback extraction, and lifecycle all live in FaunaBrowserManager.

import { createFaunaBrowserManager } from '../browser/browser-manager.js';

export function registerBrowseRoutes(app, { require: nodeRequire } = {}) {
  const browserManager = createFaunaBrowserManager({ require: nodeRequire });

  app.get('/api/browse-check', async (_req, res) => {
    try {
      res.json(await browserManager.check());
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/browse/status', (_req, res) => {
    res.json(browserManager.getStatus());
  });

  app.get('/api/browse/diagnostics', (req, res) => {
    res.json(browserManager.getDiagnostics({ limit: req.query.limit }));
  });

  app.post('/api/browse', async (req, res) => {
    const action = req.body?.action || 'extract';
    const url = req.body?.url;
    const maxChars = req.body?.maxChars || 12000;
    if (!url && action === 'navigate') return res.status(400).json({ error: 'url required' });
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    req.on('aborted', abort);
    res.on('close', abort);

    try {
      res.json(await browserManager.handleAction({ ...req.body, action, signal: abortController.signal }));
    } catch (error) {
      if (abortController.signal.aborted || error.name === 'AbortError' || error.code === 'ABORT_ERR') return;
      if ((action === 'extract' || action === 'navigate') && url) {
        try {
          return res.json(await browserManager.fetchUrlFallback(url, maxChars, abortController.signal));
        } catch (_) {}
      }
      res.status(500).json({ error: error.message });
    } finally {
      req.off?.('aborted', abort);
      res.off?.('close', abort);
    }
  });

  return {
    manager: browserManager,
    getStatus: () => browserManager.getStatus(),
    cleanup: () => browserManager.close(),
  };
}