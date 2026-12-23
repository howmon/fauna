import { retrieveOutputPage } from '../lib/tool-output-cache.js';

function parseCursor(req) {
  const value = req.query?.after ?? req.headers?.['last-event-id'] ?? 0;
  return Math.max(0, Number(value) || 0);
}

function sendEvent(res, event) {
  res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
}

function chatView(runStore, run) {
  const view = { id: run.id, generation: run.generation, conversationId: run.conversationId, projectId: run.projectId,
    turnId: run.turnId, status: run.status, cursor: 0, content: '', activity: [], plan: run.taskPlan,
    restart: run.shutdown?.restart, updatedAt: run.updatedAt, interruption: run.interruption?.reason };
  const calls = new Map();
  while (view.cursor < run.nextEventId - 1) {
    const page = runStore.events(run.id, { after: view.cursor, limit: 5000 });
    if (!page.length) throw new Error('Missing run events');
    for (const { id, type, data } of page) {
      if (id !== view.cursor + 1) throw new Error('Non-contiguous run events');
      view.cursor = id;
      if (type === 'content') view.content += data.content || '';
      if (type === 'error') view.error = data.error;
      if (type === 'notice') view.label = data.message;
      if (type === 'requires_user_action' && run.status === 'paused') view.decision = data.action;
      if (type === 'task_result') view.outcome = { status: data.status, checkStatus: data.checkStatus };
      if (type === 'tool_call') {
        const entry = { callId: data.callId, label: data.label || data.name, activity: data.activity };
        calls.set(data.callId, entry);
        view.activity.push(entry);
        view.label = entry.label;
      }
      if (type === 'tool_activity_result') {
        const entry = calls.get(data.callId);
        if (entry) {
          entry.resultSummary = data.summary;
          if (data.browserResult && entry.activity) entry.activity.browserResult = data.browserResult;
        }
      }
    }
  }
  return view;
}

function otlpAttribute(key, value) {
  const encoded = typeof value === 'boolean'
    ? { boolValue: value }
    : typeof value === 'number'
      ? { doubleValue: value }
      : { stringValue: String(value ?? '') };
  return { key, value: encoded };
}

export function runToOtlp(summary, events) {
  const run = summary.run;
  const traceId = Buffer.from(run.id).toString('hex').padEnd(32, '0').slice(0, 32);
  const startedAt = Number(run.createdAt || Date.now());
  const endedAt = Number(run.completedAt || run.updatedAt || startedAt);
  return {
    resourceSpans: [{
      resource: { attributes: [otlpAttribute('service.name', 'fauna'), otlpAttribute('fauna.run.kind', run.kind)] },
      scopeSpans: [{
        scope: { name: 'fauna.agent-runs' },
        spans: [{
          traceId,
          spanId: traceId.slice(0, 16),
          name: `${run.kind || 'agent'} run`,
          kind: 1,
          startTimeUnixNano: String(BigInt(startedAt) * 1000000n),
          endTimeUnixNano: String(BigInt(endedAt) * 1000000n),
          attributes: [
            otlpAttribute('fauna.run.id', run.id),
            otlpAttribute('fauna.run.status', run.status),
            otlpAttribute('fauna.run.event_count', events.length),
          ],
          events: events.map(event => ({
            timeUnixNano: String(BigInt(Number(event.ts) || startedAt) * 1000000n),
            name: event.type,
            attributes: [otlpAttribute('fauna.event.id', event.id), otlpAttribute('fauna.event.data', JSON.stringify(event.data || {}))],
          })),
          status: { code: run.status === 'failed' ? 2 : run.status === 'completed' ? 1 : 0 },
        }],
      }],
    }],
  };
}

export function runToTranscriptV2(summary, events) {
  return {
    formatVersion: 2,
    format: 'fauna.transcript.v2',
    exportedAt: new Date().toISOString(),
    run: summary.run,
    summary: {
      eventCount: summary.eventCount,
      modelRounds: summary.modelRounds,
      toolCalls: summary.toolCalls,
      toolFailures: summary.toolFailures,
      usage: { promptTokens: summary.promptTokens, completionTokens: summary.completionTokens },
      cacheEvents: summary.cacheEvents,
      effectEvents: summary.effectEvents,
      actionEvents: summary.actionEvents,
      durationMs: summary.durationMs,
      validation: summary.validation,
    },
    rounds: events.filter(event => ['model.request', 'model.response', 'token_usage'].includes(event.type)),
    calls: events.filter(event => event.type.startsWith('action.') || event.type === 'tool.effect'),
    cache: events.filter(event => /cache/i.test(event.type)),
    evidence: events.filter(event => event.type === 'evidence.stored').map(event => event.data),
    terminal: events.findLast(event => /^run\.(?:completed|failed|cancelled)$/.test(event.type)) || null,
  };
}

export function registerAgentRunRoutes(app, { runStore }) {
  app.get('/api/agent-runs/:id/chat-view', (req, res) => {
    const run = runStore.get(req.params.id);
    if (!run?.turnId || run.kind !== 'chat' || run.conversationId !== req.query.conversationId
      || run.turnId !== req.query.turnId || (run.projectId || '') !== (req.query.projectId || '')) {
      return res.status(404).json({ error: 'Chat run not found' });
    }
    res.setHeader('Cache-Control', 'no-store');
    if (parseCursor(req) === run.nextEventId - 1) return res.json({ unchanged: true });
    try { res.json(chatView(runStore, run)); }
    catch (error) { res.status(409).json({ error: error.message }); }
  });
  app.get('/api/agent-runs/:id/evidence/:eventId', async (req, res) => {
    const run = runStore.get(req.params.id);
    const eventId = Number(req.params.eventId);
    const offset = Number(req.query?.offset ?? 0);
    if (!Number.isSafeInteger(eventId) || eventId < 1 || !Number.isSafeInteger(offset) || offset < 0) {
      return res.status(400).json({ error: 'Invalid event or byte offset.' });
    }
    const event = run && runStore.events(run.id, { after: eventId - 1, limit: 1 })[0];
    if (event?.type !== 'evidence.stored' || event.id !== eventId || (!run.projectId && !run.taskScope?.root)) {
      return res.status(404).json({ error: 'Evidence source not found.' });
    }
    const { hash, callId, stepId } = event.data;
    const scope = { projectId: run.projectId || `workspace:${run.taskScope.root}`,
      conversationId: run.conversationId, runId: run.id };
    res.setHeader('Cache-Control', 'no-store');
    try {
      const page = await retrieveOutputPage(hash, { scope, visibility: 'run', callId, stepId, offset });
      if (!page) return res.status(410).json({ error: 'This saved observation is no longer available.' });
      return res.json(page);
    } catch (error) {
      if (error instanceof RangeError) return res.status(400).json({ error: error.message });
      console.warn('[agent-runs] Evidence read failed:', error.message);
      return res.status(500).json({ error: 'Could not read the saved observation.' });
    }
  });

  app.get('/api/agent-runs', (req, res) => {
    const runs = runStore.list({
      kind: req.query?.kind,
      status: req.query?.status,
      conversationId: req.query?.conversationId,
      projectId: req.query?.projectId,
    });
    res.json(runs);
  });

  app.get('/api/agent-runs/analytics', (req, res) => {
    const runs = runStore.list({ projectId: req.query?.projectId });
    const summaries = runs.map(run => runStore.summary(run.id)).filter(Boolean);
    res.json({
      runs: summaries.length,
      active: summaries.filter(item => ['running', 'paused'].includes(item.run.status)).length,
      completed: summaries.filter(item => item.run.status === 'completed').length,
      failed: summaries.filter(item => item.run.status === 'failed').length,
      toolCalls: summaries.reduce((sum, item) => sum + item.toolCalls, 0),
      toolFailures: summaries.reduce((sum, item) => sum + item.toolFailures, 0),
      promptTokens: summaries.reduce((sum, item) => sum + item.promptTokens, 0),
      completionTokens: summaries.reduce((sum, item) => sum + item.completionTokens, 0),
    });
  });

  app.get('/api/agent-runs/:id', (req, res) => {
    const summary = runStore.summary(req.params.id);
    if (!summary) return res.status(404).json({ error: 'Run not found' });
    res.json(summary);
  });

  app.get('/api/agent-runs/:id/events', (req, res) => {
    if (!runStore.get(req.params.id)) return res.status(404).json({ error: 'Run not found' });
    res.json(runStore.events(req.params.id, { after: parseCursor(req), limit: req.query?.limit }));
  });

  app.get('/api/agent-runs/:id/export', (req, res) => {
    const summary = runStore.summary(req.params.id);
    if (!summary) return res.status(404).json({ error: 'Run not found' });
    const events = runStore.events(req.params.id, { limit: 50000 });
    const format = String(req.query?.format || 'json').toLowerCase();
    if (!['json', 'otlp', 'transcript'].includes(format)) return res.status(400).json({ error: 'Unsupported export format' });
    res.setHeader('Content-Disposition', `attachment; filename="${req.params.id}.${format}.json"`);
    res.json(format === 'otlp' ? runToOtlp(summary, events) : format === 'transcript' ? runToTranscriptV2(summary, events) : { ...summary, events });
  });

  app.get('/api/agent-runs/:id/stream', (req, res) => {
    if (!runStore.get(req.params.id)) return res.status(404).json({ error: 'Run not found' });
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let after = parseCursor(req);
    let catchingUp = true;
    const pending = [];
    const deliver = event => {
      if (event.id <= after) return;
      after = event.id;
      sendEvent(res, event);
    };
    const unsubscribe = runStore.subscribe(req.params.id, event => catchingUp ? pending.push(event) : deliver(event));
    try {
      for (;;) {
        const page = runStore.events(req.params.id, { after, limit: 5000 });
        for (const event of page) deliver(event);
        if (page.length < 5000) break;
      }
      for (const event of pending) deliver(event);
      catchingUp = false;
    } catch (error) {
      unsubscribe();
      throw error;
    }
    const keepalive = setInterval(() => {
      try { res.write(`: keepalive ${Date.now()}\n\n`); } catch (_) {}
    }, 25000);
    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  });

  app.post('/api/agent-runs/:id/controls', (req, res) => {
    const run = runStore.get(req.params.id);
    if (!run) return res.status(404).json({ error: 'Run not found' });
    if (req.body?.action === 'steer' && !['running', 'paused'].includes(run.status)) {
      return res.status(409).json({ error: 'Run has already ended' });
    }
    try {
      const control = runStore.enqueueControl(req.params.id, req.body?.action, req.body?.payload || {});
      res.status(202).json({ ok: true, control });
    } catch (error) {
      res.status(error.code === 'control_conflict' ? 409 : 400).json({ error: error.message });
    }
  });

  app.post('/api/agent-runs/:id/pauses/:pauseId/resolve', (req, res) => {
    const run = runStore.get(req.params.id);
    if (!run) return res.status(404).json({ error: 'Run not found' });
    if (run.pause?.type === 'approval' && run.pause.payload?.toolName && req.body?.finalize === true) {
      return res.status(409).json({ error: 'Tool approval cannot complete a run' });
    }
    const pause = runStore.resolvePause(req.params.id, req.params.pauseId, req.body || {});
    if (!pause) return res.status(409).json({ error: 'Pause is no longer pending' });
    if (req.body?.finalize === true) runStore.setStatus(req.params.id, 'completed', { resumedBy: 'user' });
    res.json({ ok: true, pause });
  });
}
