import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { browserRoute } from './browser-network.js';

const traceFields = ['cursor', 'traceMethod', 'traceStatus', 'traceRoute'];
const actions = new Map([
  ['preflight', []], ['trace-har', traceFields], ['trace-summary', traceFields],
  ['describe', ['cursor']], ['inspect', ['selector', 'ref']],
  ['trace-start', []], ['trace-read', traceFields], ['trace-stop', ['cursor']],
  ['operations', ['cursor']], ['read-operation', ['operation', 'version']],
]);
export const isBrowserRead = action => actions.has(action);
export function browserReadSchema(tool, registry) {
  const fn = tool.function;
  const props = fn.parameters.properties;
  return { ...tool, function: { ...fn, parameters: { ...fn.parameters, properties: {
    ...props,
    action: { ...props.action, description: props.action.description +
      ' Native v1 (explicit target internal): describe returns controls, inspect takes selector or latest describe ref. Absent boolean control flags are false. ' +
      'preflight checks readiness. trace-start before an authorized action, trace-summary for grouped outcomes, trace-read for events, trace-har for redacted HAR 1.2 pages, trace-stop to discard. Retained until stop or run end on the same tab and origin. Filter before paging. Trace matches are candidates only.' +
      (registry ? ' operations lists reviewed comparisons; read-operation takes operation and version.' : '') },
    cursor: { type: 'string', description: 'Opaque nextCursor from the previous page of this read.' },
    traceMethod: { type: 'string', enum: ['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'] },
    traceStatus: { type: 'integer', minimum: 100, maximum: 599 },
    traceRoute: { type: 'string', description: 'Substring of the redacted route, not a URL or query.' },
    ...(registry ? { operation: { type: 'string' }, version: { type: 'integer', minimum: 1 } } : {}),
  } } } };
}
const identifier = /^[a-z][a-z0-9_-]{0,47}$/;
const failure = code => ({ ok: false, code, error: code.replaceAll('_', ' ') });

export function validBrowserRead(args) {
  const fields = actions.get(args.action);
  if (!fields || args.target !== 'internal' || Object.keys(args).some(key =>
    !['action', 'target', ...fields].includes(key))) return false;
  if ('cursor' in args && (typeof args.cursor !== 'string' || !/^[a-f0-9-]{36}$/.test(args.cursor))) return false;
  if ('traceMethod' in args && (typeof args.traceMethod !== 'string' || !/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(args.traceMethod))) return false;
  if ('traceStatus' in args && (!Number.isInteger(args.traceStatus) || args.traceStatus < 100 || args.traceStatus > 599)) return false;
  if ('traceRoute' in args && (typeof args.traceRoute !== 'string' || !/^[a-zA-Z0-9_:/-]{1,96}$/.test(args.traceRoute))) return false;
  if (args.action === 'inspect') {
    if ('ref' in args) return !('selector' in args) && typeof args.ref === 'string' && /^control-[a-f0-9-]{36}-\d$/.test(args.ref);
    return typeof args.selector === 'string' && /^[\w.# >:()+-]{1,480}$/.test(args.selector)
      && !args.selector.replace(/:nth-child\(\d+\)/g, '').includes(':');
  }
  return args.action !== 'read-operation' || (typeof args.operation === 'string' && identifier.test(args.operation)
    && Number.isSafeInteger(args.version) && args.version > 0);
}

// Runs in an isolated guest world. Return structural metadata, never input values,
// arbitrary page text, labels supplied by scripts, HTML, or form destinations.
function inspectPage(action, selector, cursor, operation, snapshot, ref) {
  const controls = 'form,button,input:not([type=hidden]),select,textarea,a[href],output,[role],iframe';
  const fail = code => ({ ok: false, code });
  const key = Symbol.for('fauna.browserApi.refs');
  if (action === 'describe') document[key] = new Map();
  if (ref && (!document[key]?.get(ref)?.isConnected || document[key].get(ref) !== document.querySelector(selector))) {
    return fail('stale_ref');
  }
  let nodes;
  try { nodes = document.querySelectorAll(operation?.selector || selector || controls); }
  catch { return fail('invalid_selector'); }
  if (action !== 'describe' && nodes.length !== 1) return fail(nodes.length ? 'ambiguous' : 'not_observed');
  if (cursor > nodes.length) return fail('invalid_cursor');
  const elements = [];
  for (let i = cursor; i < Math.min(nodes.length, cursor + 8); i++) {
    const node = nodes[i];
    const visible = !!node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    if (operation) {
      if (!visible || !node.matches('output,td,th,[role=status]')) return fail('contract_drift');
      const text = node.textContent.trim();
      if (!/^-?\d{1,12}(?:\.\d{1,4})?$/.test(text)) return fail('contract_drift');
      return { ok: true, data: { matches: Number(text) === operation.expected } };
    }
    if (node.localName === 'iframe' && action === 'inspect') return fail('unsupported_frame');
    const parts = [];
    for (let el = action === 'describe' ? node : null; el; el = el.parentElement) {
      if (parts.length >= 24) return fail('unsupported_depth');
      let n = 1;
      for (let prev = el.previousElementSibling; prev; prev = prev.previousElementSibling) n++;
      parts.unshift(`:nth-child(${n})`);
    }
    const form = node.closest('form');
    const input = node.localName === 'input';
    const linked = document.getElementById(node.getAttribute('aria-controls') || '');
    const item = {
      selector: action === 'describe' ? parts.join('>') : undefined, visible,
      tag: /^(form|input|select|textarea|a|button|output|td|th|iframe)$/.test(node.localName) ? node.localName : 'element',
      role: /^(button|combobox|option|listbox|textbox|checkbox|radio|alert|status|dialog|link)$/.test(node.role) ? node.role : undefined,
      disabled: node.matches(':disabled,[aria-disabled=true]') || undefined,
      required: node.matches(':required,[aria-required=true]') || undefined,
      invalid: node.matches(':invalid,[aria-invalid=true]') || undefined,
      readOnly: node.readOnly === true || undefined,
      labelled: node.labels?.length || node.hasAttribute('aria-label') || node.hasAttribute('aria-labelledby') ? true : undefined,
      inputType: input ? node.type : undefined,
      maxLength: input && node.maxLength >= 0 ? node.maxLength : undefined,
      options: node.localName === 'select' ? node.options.length : linked?.querySelectorAll('[role=option]').length,
      formMethod: form && ['get','post','dialog'].includes(form.method) ? form.method : undefined,
      sameOrigin: (form && typeof form.action === 'string' && new URL(form.action, location.href).origin === location.origin) || undefined,
    };
    if (action === 'describe') {
      item.ref = `control-${snapshot}-${i - cursor}`;
      document[key].set(item.ref, node);
    }
    elements.push(item);
  }
  const nextCursor = cursor + elements.length;
  return { ok: true, data: { ready: document.readyState, matched: nodes.length, elements },
    ...(nextCursor < nodes.length ? { nextCursor, truncated: true } : {}) };
}

// Reviewed, declarative projections live outside the project. No URL fetches,
// stored data, executable expressions or credentials are accepted.
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function operations(scope, url) {
  try {
    return reviewedOperations(scope, url);
  } catch (error) {
    console.warn('[browser-api] invalid registry or source:', error.name);
    return null;
  }
}

function reviewedOperations(scope, url) {
  if (process.env.FAUNA_BROWSER_REGISTRY !== '1' || !scope.projectId) return [];
  const file = path.join(scope.configDir, 'browser-operations.json');
  if (!fs.existsSync(file)) return [];
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 65536) return null;
  const bytes = fs.readFileSync(file);
  if (digest(bytes) !== process.env.FAUNA_BROWSER_REGISTRY_SHA256) return null;
  const list = JSON.parse(bytes);
  if (!Array.isArray(list) || list.length > 100) return null;
  const matching = list.filter(op => op?.projectId === scope.projectId && op.workspace === scope.workspace
    && op.origin === url.origin && op.path === url.pathname && op.reviewed === true && Date.parse(op.expires) > Date.now());
  if (new Set(matching.map(op => op.id)).size !== matching.length) return null;
  return matching.every(op => typeof op.id === 'string' && identifier.test(op.id)
    && typeof op.reviewer === 'string' && op.reviewer.trim() && op.role === 'public'
    && typeof op.source === 'string' && sourceMatches(scope.workspace, op)
    && Number.isSafeInteger(op.version) && op.version > 0 && Number.isFinite(op.expected)
    && validBrowserRead({ target: 'internal', action: 'inspect', selector: op.selector })
    && Object.keys(op).every(k => ['id','version','expected','selector','projectId','workspace','origin','path','reviewed','expires','source','sha256','reviewer','role'].includes(k)))
    ? matching : null;
}

function sourceMatches(root, op) {
  const workspace = fs.realpathSync(root);
  const file = fs.realpathSync(path.resolve(workspace, op.source));
  const stat = fs.statSync(file);
  return workspace === root && file.startsWith(workspace + path.sep) && stat.isFile()
    && stat.size <= 1024 * 1024 && digest(fs.readFileSync(file)) === op.sha256;
}

export function traceSourceCandidates(events, matches) {
  const candidates = [];
  for (const event of events) {
    if (!event.route.startsWith('/') || event.route.includes(':') || event.route.length < 3) continue;
    for (const hit of matches) {
      if (!Number.isInteger(hit.line) || typeof hit.text !== 'string' || typeof hit.path !== 'string') continue;
      if (!hit.text.split(/['"`]/).includes(event.route)) continue;
      const method = /\b(get|post|put|delete|patch)\b/i.exec(hit.text)?.[1]?.toUpperCase();
      if (method && method !== event.method) continue;
      candidates.push({ observationId: event.observationId, sequence: event.sequence, method: event.method,
        route: event.route, status: event.status, path: hit.path, line: hit.line, lineHash: digest(hit.text),
        confidence: method ? 'method_route_candidate' : 'route_candidate' });
      if (candidates.length === 8) return candidates;
    }
  }
  return candidates;
}

export function createBrowserApi() {
  const pending = new Map();
  const bindings = new Map();
  function release(scope) {
    for (const call of pending.values()) if (call.scope === scope) call.finish(failure('cancelled'));
    const binding = bindings.get(scope);
    binding?.signal.removeEventListener('abort', binding.cancel);
    binding?.network.stop(scope);
    bindings.delete(scope);
  }
  function request(scope, args, dispatch, signal) {
    if (!validBrowserRead(args)) return Promise.resolve(failure('invalid_browser_action'));
    if (signal.aborted) return Promise.resolve(failure('cancelled'));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const deadline = Date.now() + 15000;
      const abort = () => finish(failure('cancelled'));
      const timer = setTimeout(() => finish(failure('browser_timeout')), 15000);
      function finish(value) {
        if (!pending.delete(id)) return;
        if (!value.ok && ['target_changed','cancelled','browser_timeout','permission_denied'].includes(value.code)) {
          bindings.get(scope)?.network.stop(scope);
        }
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        const result = { version: 1, observationId: id, source: 'internal', observedAt: Date.now(),
          truncated: false, ...value };
        if (!result.ok) result.error = result.code.replaceAll('_', ' ');
        resolve(Buffer.byteLength(JSON.stringify(result)) <= 8000 ? result :
          { version: 1, observationId: id, source: 'internal', observedAt: Date.now(), truncated: true, ...failure('result_too_large') });
      }
      pending.set(id, { scope, args, finish, deadline, signal });
      signal.addEventListener('abort', abort, { once: true });
      try { dispatch({ id, version: 1, deadline }); }
      catch (error) { reject(error); finish(failure('dispatch_failed')); }
    });
  }

  async function receive(sender, network, message) {
    const call = pending.get(message?.id);
    if (!call || message.version !== 1 || Date.now() >= call.deadline
      || Object.keys(message).some(key => !['id','version','deadline','phase','guestId','tabId','projectId','conversationId','runId','turnId'].includes(key))) return false;
    const { args, scope, finish } = call;
    if (message.conversationId !== scope.conversationId || message.projectId !== scope.projectId
      || message.runId !== scope.runId || message.turnId !== scope.turnId) return false;
    const wc = network.ownedGuest(sender, message.guestId);
    if (message.phase === 'cancel' && (!call.sender || call.sender === sender)) {
      finish(failure('target_changed'));
      return true;
    }
    if (!wc || wc.isDestroyed() || !message.tabId) return false;
    const prior = bindings.get(scope);
    if (prior && (prior.wc !== wc || prior.sender !== sender || prior.tabId !== message.tabId)) {
      if (message.phase !== 'read' || call.sender) return false;
      finish(failure('target_changed'));
      return false;
    }
    if (!scope.allowed()) { finish(failure('permission_denied')); return false; }
    if (message.phase === 'commit') {
      if (!call.result || call.sender !== sender || prior?.wc !== wc) return false;
      if (call.url !== wc.getURL() || call.epoch !== network.epoch(wc)) {
        finish(failure('target_changed'));
        return false;
      }
      if (call.operation && !operations(scope, new URL(call.url))?.some(op => JSON.stringify(op) === JSON.stringify(call.operation))) {
        finish(failure('contract_drift'));
        return false;
      }
      if (call.result.ok && !Number.isInteger(call.result.nextCursor)) prior.pages.delete(args.action);
      if (call.result.ok && Number.isInteger(call.result.nextCursor)) {
        const key = args.action === 'trace-stop' ? 'trace-read' : args.action;
        const token = randomUUID();
        prior.pages.set(key, { token, offset: call.result.nextCursor, epoch: call.epoch, filter: call.filter });
        call.result.nextCursor = args.action === 'trace-stop' ? null : token;
      }
      finish(call.result);
      return true;
    }
    if (message.phase !== 'read' || call.sender) return false;
    call.sender = sender;
    call.url = wc.getURL();
    call.epoch = network.epoch(wc);
    if (!/^https?:\/\//i.test(call.url)) { finish(failure('unsupported_target')); return false; }
    const url = new URL(call.url);
    const binding = prior || { wc, network, sender, tabId: message.tabId, origin: url.origin, pages: new Map() };
    if (binding.origin !== url.origin) { finish(failure('target_changed')); return false; }
    if (!prior) {
      binding.signal = call.signal;
      binding.cancel = () => release(scope);
      binding.signal.addEventListener('abort', binding.cancel, { once: true });
      bindings.set(scope, binding);
    }
    try {
      const page = binding.pages.get(args.action === 'trace-stop' ? 'trace-read' : args.action);
      if (args.cursor && (args.cursor !== page?.token || (!args.action.startsWith('trace-') && page.epoch !== call.epoch))) {
        finish(failure('invalid_cursor'));
        return false;
      }
      const cursor = args.cursor ? page.offset : 0;
      if (args.action === 'preflight' || args.action.startsWith('trace-')) {
        const filter = { method: args.traceMethod, status: args.traceStatus, route: args.traceRoute };
        if (args.cursor && Object.entries(filter).some(([key, value]) => value !== undefined && value !== page.filter?.[key])) {
          finish(failure('invalid_cursor'));
          return false;
        }
        call.filter = args.cursor ? page.filter : filter;
        call.result = network.trace(scope, wc, args.action, cursor, call.filter);
        if (args.action === 'trace-start' && call.result.ok) {
          for (const key of binding.pages.keys()) if (key.startsWith('trace-')) binding.pages.delete(key);
        }
      } else {
        let operation;
        if (['operations', 'read-operation'].includes(args.action)) {
          const list = operations(scope, url);
          if (!list) { finish(failure('invalid_registry')); return false; }
          if (args.action === 'operations') {
            const items = list.slice(cursor, cursor + 15).map(({ id, version }) => ({ id, version }));
            call.result = { ok: true, data: { items }, nextCursor: cursor + items.length, truncated: cursor + items.length < list.length };
            return true;
          }
          operation = list.find(op => op.id === args.operation && op.version === args.version);
          if (!operation) { finish(failure('operation_unavailable')); return false; }
          call.operation = operation;
        }
        let selector = args.selector;
        if (args.ref) {
          const saved = binding.refs?.get(args.ref);
          if (!saved || saved.epoch !== call.epoch) { finish(failure('stale_ref')); return false; }
          selector = saved.selector;
        }
        const inputs = JSON.stringify([args.action, selector, cursor, operation && { selector: operation.selector, expected: operation.expected },
          randomUUID(), args.ref]);
        const inspect = () => wc.executeJavaScriptInIsolatedWorld(1107, [{ code: `(${inspectPage.toString()})(...${inputs})` }]);
        let result = await inspect();
        for (let i = 0; i < 10 && result.code === 'not_observed' && pending.has(message.id); i++) {
          await new Promise(resolve => setTimeout(resolve, 150));
          if (!pending.has(message.id) || wc.isDestroyed() || network.epoch(wc) !== call.epoch) {
            finish(failure('target_changed'));
            return false;
          }
          result = await inspect();
        }
        if (result.ok && args.action === 'describe') {
          result.data.route = browserRoute(url);
          result.data.frameScope = 'main';
          binding.refs = new Map();
          for (const el of result.data.elements) {
            binding.refs.set(el.ref, { selector: el.selector, epoch: call.epoch });
          }
        }
        call.result = result;
      }
      return true;
    } catch (error) {
      console.warn('[browser-api] inspection failed:', error.name);
      finish(failure('inspection_failed'));
      return false;
    }
  }
  function markAction(scope, id) {
    bindings.get(scope)?.network.markAction(scope, id);
  }
  return { request, receive, release, markAction };
}

export const browserApi = createBrowserApi();
