export function registerFactoryRoutes(app, { factory, models }) {
  const base = '/api/projects/:id/factory';
  const route = handler => async (req, res) => {
    try { await handler(req, res); }
    catch (error) {
      console.warn('[factory-route]', error.message);
      res.status(/not found/i.test(error.message) ? 404 : /changed|already|owned/i.test(error.message) ? 409 : 400)
        .json({ error: error.message, ...(Number.isInteger(error.factoryRevision) ? { revision: error.factoryRevision } : {}) });
    }
  };
  app.get(base + '/status', route(async (req, res) => {
    res.json({ enabled: factory.get(req.params.id).config.enabled });
  }));
  app.get(base, route(async (req, res) => {
    const state = factory.get(req.params.id);
    let available;
    try { available = { models: await models() }; }
    catch (error) {
      console.warn('[factory-route] model discovery failed:', error.message);
      available = { models: [], modelError: 'Model discovery unavailable: ' + error.message };
    }
    res.json({ ...state, busy: factory.isActive(req.params.id), ...available });
  }));
  app.patch(base, route(async (req, res) => {
    const state = await factory.configure(req.params.id, req.body.config, req.body.revision);
    res.json(state);
    if (state.config.enabled) factory.kickstart(req.params.id);
  }));
  app.post(base + '/suggestions', route(async (req, res) => {
    const controller = new AbortController();
    const disconnected = () => { if (!res.writableEnded) controller.abort(new Error('Factory setup request disconnected')); };
    res.once('close', disconnected);
    try { res.json(await factory.suggestSettings(req.params.id, req.body, controller.signal)); }
    finally { res.off('close', disconnected); }
  }));
  app.post(base + '/research', route(async (req, res) => {
    res.json(await factory.research(req.params.id));
  }));
  app.post(base + '/admissions', route(async (req, res) => {
    res.json({ feature: await factory.admit(req.params.id, req.body?.ideaId, true) });
  }));
  app.post(base + '/ideas/:ideaId/decision', route(async (req, res) => {
    if (req.body?.action === 'regrade') {
      res.json(await factory.regrade(req.params.id, req.params.ideaId));
      return;
    }
    factory.decision(req.params.id, req.params.ideaId, req.body?.action);
    res.json({ ok: true });
  }));
  app.post(base + '/controls', route(async (req, res) => {
    factory.control(req.params.id, req.body?.action, req.body?.featureId);
    res.json({ ok: true });
  }));
}
