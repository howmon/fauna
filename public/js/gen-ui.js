// ── Generative UI — inline artifact renderer ──────────────────────────────
// Renders json-render-compatible flat specs (root + elements map) directly
// in the chat message using vanilla JS components. AI can emit:
//
//   ```gen-ui
//   { "root": "card-1", "elements": { ... } }
//   ```
//
// Supported component types: Card, Stack, Heading, Text, Badge, Stat,
// Table, List, Progress, Alert, Button, Divider, KeyValue, Grid, Code, Image, SVG,
// BarChart, LineChart, AreaChart, PieChart, DonutChart, RadialChart, Gauge,
// RadarChart/SpiderChart, Heatmap/HeatMap, Sankey/SankeyChart, ScatterChart, BubbleChart
//
// Actions: copy_text, open_url, toggle_visible, setState

// ── JSON recovery helper ──────────────────────────────────────────────────
// Escape unescaped control characters (newline, tab, etc.) that appear
// inside JSON string literals. Used as a fallback when JSON.parse rejects
// raw model output that embedded multi-line markup directly into a string.
function _sanitizeJsonControlChars(raw) {
  var out = '';
  var inStr = false;
  var esc = false;
  for (var i = 0; i < raw.length; i++) {
    var ch = raw.charAt(i);
    var code = raw.charCodeAt(i);
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      if (ch === '"') { out += ch; inStr = false; continue; }
      if (code < 0x20) {
        if (ch === '\n') out += '\\n';
        else if (ch === '\r') out += '\\r';
        else if (ch === '\t') out += '\\t';
        else if (ch === '\b') out += '\\b';
        else if (ch === '\f') out += '\\f';
        else out += '\\u' + ('0000' + code.toString(16)).slice(-4);
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return out;
}

// Second-pass recovery: when the model emits an unescaped \" inside a string
// value (e.g. \`"text": "She said "hi""\`), JSON.parse rejects with
// "Unterminated string". We look at each \" while inside a string — if the
// next non-whitespace character is NOT a structural close (\`,\`, \`}\`, \`]\`,
// \`:\`) and not end-of-input, treat it as a content quote and escape it.
function _escapeStrayQuotes(raw) {
  var out = '';
  var inStr = false;
  var esc = false;
  for (var i = 0; i < raw.length; i++) {
    var ch = raw.charAt(i);
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      if (ch === '"') {
        // Lookahead: skip whitespace, see what's next.
        var j = i + 1;
        while (j < raw.length && (raw.charAt(j) === ' ' || raw.charAt(j) === '\t' || raw.charAt(j) === '\n' || raw.charAt(j) === '\r')) j++;
        var next = j < raw.length ? raw.charAt(j) : '';
        if (next === ',' || next === '}' || next === ']' || next === ':' || next === '') {
          out += ch; inStr = false; continue;
        }
        // Stray quote inside a string — escape it.
        out += '\\"';
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return out;
}

// Third-pass recovery: sometimes the model emits valid JSON followed by
// extra narrative text in the same gen-ui fence. Extract the first complete
// JSON object/array and parse only that value.
function _extractLeadingJsonValue(raw) {
  var s = String(raw || '');
  var start = -1;
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i);
    if (c === '{' || c === '[') { start = i; break; }
    if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') return '';
  }
  if (start < 0) return '';

  var depth = 0;
  var inStr = false;
  var esc = false;
  for (var j = start; j < s.length; j++) {
    var ch = s.charAt(j);
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') { inStr = false; continue; }
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{' || ch === '[') { depth++; continue; }
    if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return s.slice(start, j + 1);
      continue;
    }
  }
  return '';
}

function _normalizeFenceAndQuotes(raw) {
  var s = String(raw || '').trim();
  s = s
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'");
  s = s.replace(/^```(?:gen-ui|gen_ui|json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  return s;
}

function _stripJsonCommentsAndTrailingCommas(raw) {
  var s = String(raw || '');
  var out = '';
  var inStr = false;
  var esc = false;
  var inLine = false;
  var inBlock = false;
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    var nx = s.charAt(i + 1);

    if (inLine) {
      if (ch === '\n' || ch === '\r') { inLine = false; out += ch; }
      continue;
    }
    if (inBlock) {
      if (ch === '*' && nx === '/') { inBlock = false; i++; }
      continue;
    }

    if (inStr) {
      out += ch;
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }

    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '/' && nx === '/') { inLine = true; i++; continue; }
    if (ch === '/' && nx === '*') { inBlock = true; i++; continue; }
    out += ch;
  }

  var cleaned = '';
  inStr = false;
  esc = false;
  for (var j = 0; j < out.length; j++) {
    var c = out.charAt(j);
    if (inStr) {
      cleaned += c;
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; cleaned += c; continue; }
    if (c === ',') {
      var k = j + 1;
      while (k < out.length && /\s/.test(out.charAt(k))) k++;
      var tail = out.charAt(k);
      if (tail === '}' || tail === ']') continue;
    }
    cleaned += c;
  }
  return cleaned;
}

function _quoteUnquotedJsonKeys(raw) {
  return String(raw || '').replace(/([\{,]\s*)([A-Za-z_$][\w$-]*)(\s*:)/g, '$1"$2"$3');
}

function _convertSingleQuotedStrings(raw) {
  var s = String(raw || '');
  var out = '';
  var inDouble = false;
  var inSingle = false;
  var esc = false;
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (inSingle) {
      if (esc) {
        out += ch;
        esc = false;
        continue;
      }
      if (ch === '\\') {
        out += '\\';
        esc = true;
        continue;
      }
      if (ch === '"') {
        out += '\\"';
        continue;
      }
      if (ch === "'") {
        out += '"';
        inSingle = false;
        continue;
      }
      out += ch;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (esc) {
        esc = false;
      } else if (ch === '\\') {
        esc = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += '"';
      continue;
    }
    out += ch;
  }
  return out;
}

function _normalizeJsLikeLiterals(raw) {
  return String(raw || '')
    .replace(/\bundefined\b/g, 'null')
    .replace(/\bNone\b/g, 'null')
    .replace(/\bTrue\b/g, 'true')
    .replace(/\bFalse\b/g, 'false');
}

function _parseGenUiSpecLoose(raw) {
  var base = _normalizeFenceAndQuotes(String(raw || '').trim());
  var leading = _extractLeadingJsonValue(base);
  var seeds = [base];
  if (leading) seeds.push(leading);
  var tries = [];
  var seen = Object.create(null);
  function push(v) {
    var key = String(v || '').trim();
    if (!key || seen[key]) return;
    seen[key] = true;
    tries.push(key);
  }
  for (var i = 0; i < seeds.length; i++) {
    var s = seeds[i];
    var t0 = _normalizeFenceAndQuotes(s);
    var t1 = _sanitizeJsonControlChars(t0);
    var t2 = _stripJsonCommentsAndTrailingCommas(t0);
    var t3 = _quoteUnquotedJsonKeys(t2);
    var t4 = _convertSingleQuotedStrings(t3);
    var t5 = _normalizeJsLikeLiterals(t4);
    var t6 = _escapeStrayQuotes(_sanitizeJsonControlChars(t5));
    push(t0);
    push(t1);
    push(_escapeStrayQuotes(t1));
    push(t2);
    push(t3);
    push(t4);
    push(t5);
    push(t6);
  }
  var firstErr = null;
  for (var j = 0; j < tries.length; j++) {
    try {
      return { spec: JSON.parse(tries[j]), specJson: tries[j], error: null };
    } catch (err) {
      if (!firstErr) firstErr = err;
    }
  }
  return { spec: null, specJson: base, error: firstErr || new Error('Failed to parse gen-ui block') };
}

// ── State store (per-spec instance) ──────────────────────────────────────

function _genUiCreateState(initialState) {
  var state = Object.assign({}, initialState || {});
  var listeners = [];
  return {
    get: function(path) {
      var parts = (path || '').replace(/^\//, '').split('/');
      var cur = state;
      for (var i = 0; i < parts.length; i++) {
        if (cur == null) return undefined;
        cur = cur[parts[i]];
      }
      return cur;
    },
    set: function(path, value) {
      var parts = (path || '').replace(/^\//, '').split('/');
      var cur = state;
      for (var i = 0; i < parts.length - 1; i++) {
        if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = value;
      listeners.forEach(function(fn) { try { fn(state); } catch(_) {} });
    },
    // Persist a value without notifying subscribers (avoids re-rendering, e.g.
    // tearing down a playing media element when dismissing a fact).
    setQuiet: function(path, value) {
      var parts = (path || '').replace(/^\//, '').split('/');
      var cur = state;
      for (var i = 0; i < parts.length - 1; i++) {
        if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = value;
    },
    subscribe: function(fn) { listeners.push(fn); },
    snapshot: function() { return state; }
  };
}

// ── Expression resolution ─────────────────────────────────────────────────

function _genUiResolve(expr, store) {
  if (expr === null || expr === undefined) return expr;
  if (typeof expr !== 'object') return expr;
  // { $state: "/path" }
  if (expr.$state !== undefined) return store.get(expr.$state);
  // { $template: "Hello ${/user/name}!" }
  if (expr.$template) {
    return expr.$template.replace(/\$\{([^}]+)\}/g, function(_, p) { return store.get(p) != null ? store.get(p) : ''; });
  }
  // { $cond, $then, $else }
  if (expr.$cond !== undefined) {
    var cond = _genUiResolve(expr.$cond, store);
    var result = expr.eq !== undefined ? cond == expr.eq : !!cond;
    return result ? _genUiResolve(expr.$then, store) : _genUiResolve(expr.$else, store);
  }
  // { $bindState: "/path" } — keep as-is; it's a binding sentinel that
  // form-field renderers (Input/Select/Checkbox/…) look for explicitly.
  if (expr.$bindState !== undefined) return expr;
  // Arrays: resolve each element.
  if (Array.isArray(expr)) {
    return expr.map(function(item) { return _genUiResolve(item, store); });
  }
  // Plain object: resolve nested fields so dynamic exprs inside
  // actionParams / options / etc. interpolate (e.g. a Submit button's
  // send_prompt text reading collected form state).
  var out = {};
  Object.keys(expr).forEach(function(k) { out[k] = _genUiResolve(expr[k], store); });
  return out;
}

function _genUiProps(rawProps, store) {
  var out = {};
  if (!rawProps) return out;
  Object.keys(rawProps).forEach(function(k) { out[k] = _genUiResolve(rawProps[k], store); });
  return out;
}

// ── Visibility check ─────────────────────────────────────────────────────

function _genUiVisible(el, store) {
  if (!el.visible) return true;
  var rules = Array.isArray(el.visible) ? el.visible : [el.visible];
  return rules.every(function(rule) {
    var val = store.get(rule.$state);
    var result = rule.eq !== undefined ? val == rule.eq : !!val;
    return rule.not ? !result : result;
  });
}

// ── Action dispatch ──────────────────────────────────────────────────────

function _genUiDispatch(action, params, store, rootEl) {
  if (!action) return;
  switch (action) {
    case 'setState':
      if (params && params.statePath) store.set(params.statePath, params.value);
      break;
    case 'toggle_visible': {
      var path = params && params.statePath;
      if (path) store.set(path, !store.get(path));
      break;
    }
    case 'copy_text': {
      var text = params && params.text;
      if (text && navigator.clipboard) navigator.clipboard.writeText(text).catch(function(){});
      if (typeof showToast === 'function') showToast('Copied!');
      break;
    }
    case 'open_url': {
      var url = params && params.url;
      if (url && /^https?:\/\//.test(url)) window.open(url, '_blank', 'noopener');
      break;
    }
    case 'prefill_chat': {
      // Drop a suggested prompt into the composer without sending.
      // Lets a gen-ui Button seed a follow-up the user can edit before hitting send.
      // Inside the Explore page, route to Explore's own (project-less) conversation.
      if (window._faunaExplorer && window._faunaExplorer.open && typeof window._explorerHandoff === 'function') {
        if (params && typeof params.text === 'string') window._explorerHandoff(params.text, { send: false });
        break;
      }
      var inputEl = document.getElementById('msg-input');
      if (inputEl && params && typeof params.text === 'string') {
        inputEl.value = params.text;
        // Fire 'input' so autosize / send-button-enable listeners react.
        try { inputEl.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
        try { inputEl.focus(); } catch (_) {}
      }
      break;
    }
    case 'send_prompt': {
      // Prefill the composer AND auto-submit. One-tap follow-up.
      // Inside the Explore page, route to Explore's own (project-less) conversation.
      if (window._faunaExplorer && window._faunaExplorer.open && typeof window._explorerHandoff === 'function') {
        if (params && typeof params.text === 'string') window._explorerHandoff(params.text, { send: true });
        break;
      }
      var inputEl2 = document.getElementById('msg-input');
      if (inputEl2 && params && typeof params.text === 'string') {
        inputEl2.value = params.text;
        try { inputEl2.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
        if (typeof sendMessage === 'function') {
          // Defer so the input event finishes before send pulls .value.
          setTimeout(function() { try { sendMessage(); } catch (_) {} }, 0);
        }
      }
      break;
    }
    case 'open_artifact': {
      // Open an existing artifact in the right pane by id.
      var aid = params && params.id;
      if (aid && typeof openArtifact === 'function') {
        try { openArtifact(aid); } catch (_) {}
      }
      break;
    }
    case 'explore_into': {
      // Drill deeper on the Explore page — push a new gen-ui journey node.
      // Handled by public/js/explorer.js; no-op elsewhere.
      if (typeof window.faunaExploreInto === 'function') {
        try { window.faunaExploreInto(params || {}); } catch (_) {}
      }
      break;
    }
    default: break;
  }
}

// ── Media helpers ─────────────────────────────────────────────────────────

function _guiDetectMediaType(src) {
  if (!src) return 'video';
  if (/youtube\.com|youtu\.be/.test(src)) return 'youtube';
  if (/\.(mp3|wav|ogg|aac|m4a|flac)(\?|$)/i.test(src)) return 'audio';
  if (/\.(png|jpe?g|gif|webp|svg|avif)(\?|$)/i.test(src)) return 'image';
  return 'video';
}

function _guiIsPlaceholderMediaValue(value) {
  var raw = String(value || '').trim().toLowerCase();
  if (!raw) return true;
  return /(^|[\/=_-])(placeholder|sample|example|dummy|todo|tbd)([\/?&#._-]|$)/.test(raw) ||
         /^0{6,}$/.test(raw) ||
         raw === 'aaaaaaaaaaa' ||
         raw === '-----------' ||
         raw === '___________';
}

function _guiIsValidYouTubeId(id) {
  return /^[A-Za-z0-9_-]{11}$/.test(id || '') && !_guiIsPlaceholderMediaValue(id);
}

// Reject URLs that are inherently short-lived or 502-prone through our image
// proxy, so we never even request them (avoids broken tiles + console noise):
//  - GitHub signed user-content (private-user-images / camo) — JWTs expire in minutes → 404.
//  - Any URL carrying a signature/expiry query token (S3 X-Amz-*, jwt, sig, token, expires).
//  - Dynamic Open-Graph image endpoints (opengraph-image / og-image / /api/og) — frequently 502.
function _guiIsEphemeralImageUrl(value) {
  var raw = String(value || '').trim();
  if (!raw) return false;
  if (/^data:|^blob:/i.test(raw)) return false;
  if (/private-user-images\.githubusercontent|camo\.githubusercontent/i.test(raw)) return true;
  if (/[?&](jwt|x-amz-signature|x-amz-credential|signature|sig|token|expires)=/i.test(raw)) return true;
  if (/\b(opengraph-image|og-image)\b|\/api\/og(\/|\?|$)/i.test(raw)) return true;
  return false;
}function _guiSafeThumbnailUrl(url) {
  if (!url || _guiIsPlaceholderMediaValue(url)) return '';
  var raw = String(url).trim();
  try {
    var parsed = new URL(raw, window.location.origin);
    var host = parsed.hostname.replace(/^www\./, '').replace(/^m\./, '');
    var parts = parsed.pathname.split('/').filter(Boolean);
    if ((host === 'i.ytimg.com' || host === 'img.youtube.com') && parts[0] === 'vi') {
      return _guiYouTubeThumbnailUrl(parts[1]);
    }
  } catch (_) {}
  return raw;
}

function _guiResolveImageUrl(rawUrl) {
  if (!rawUrl) return '';
  var src = String(rawUrl).trim();
  if (!src) return '';
  if (/^data:image\//i.test(src) || /^blob:/i.test(src)) return src;
  if (/^\/api\//.test(src)) return src;
  try {
    var parsed = new URL(src, window.location.origin);
    if (/^https?:$/i.test(parsed.protocol)) {
      return '/api/fetch-image?url=' + encodeURIComponent(parsed.href);
    }
  } catch (_) {}
  return src;
}

// Hide images whose URL is dead (proxy 404/415/timeout) so broken-image icons
// don't litter the layout. Collapses the element (and a wrapper that held only it).
function _guiAttachImageFallback(img) {
  if (!img) return;
  img.addEventListener('error', function () {
    img.style.display = 'none';
    img.setAttribute('data-gui-broken', '1');
    var p = img.parentElement;
    if (p && p.children.length === 1 &&
        /^(FIGURE|PICTURE|SPAN|DIV|A)$/.test(p.tagName) &&
        (p.className || '').indexOf('gui-') !== -1) {
      p.style.display = 'none';
    }
  }, { once: true });
}

function _guiExtractYouTubeId(url) {
  if (!url) return null;
  var raw = String(url).trim();
  if (_guiIsPlaceholderMediaValue(raw)) return null;
  var bare = raw.match(/^[A-Za-z0-9_-]{11}$/);
  if (bare && _guiIsValidYouTubeId(bare[0])) return bare[0];

  function fromUrl(value) {
    var parsed;
    try { parsed = new URL(value); }
    catch (_) {
      try { parsed = new URL('https://' + value.replace(/^\/\//, '')); }
      catch (_) { return null; }
    }

    var host = parsed.hostname.replace(/^www\./, '').replace(/^m\./, '');
    var parts = parsed.pathname.split('/').filter(Boolean);
    var candidate = null;

    if (host === 'youtu.be') candidate = parts[0];
    if (!candidate && /(^|\.)youtube(?:-nocookie)?\.com$/.test(host)) {
      candidate = parsed.searchParams.get('v') || parsed.searchParams.get('vi');
      if (!candidate && ['embed', 'shorts', 'live', 'v', 'e'].indexOf(parts[0]) !== -1) candidate = parts[1];
      if (!candidate && parts[0] === 'watch') candidate = parsed.searchParams.get('v');
      if (!candidate && parsed.searchParams.get('u')) candidate = fromUrl(parsed.searchParams.get('u'));
    }

    return _guiIsValidYouTubeId(candidate || '') ? candidate : null;
  }

  var id = fromUrl(raw);
  if (id) return id;
  var m = raw.match(/(?:v=|vi=|youtu\.be\/|embed\/|shorts\/|live\/|\/v\/|\/e\/)([A-Za-z0-9_-]{11})/);
  return m && _guiIsValidYouTubeId(m[1]) ? m[1] : null;
}

function _guiYouTubeThumbnailUrl(id) {
  return _guiIsValidYouTubeId(id) ? '/api/youtube-thumbnail?id=' + encodeURIComponent(id) : '';
}

function _guiNormalizeStats(stats) {
  if (!stats) return [];
  if (!Array.isArray(stats) && typeof stats === 'object') {
    return Object.keys(stats).map(function(key) { return { label: key, value: stats[key] }; });
  }
  return (Array.isArray(stats) ? stats : []).map(function(stat) {
    if (typeof stat === 'string' || typeof stat === 'number') return { value: stat };
    return stat || {};
  }).filter(function(stat) { return stat.value != null || stat.label != null; });
}

function _guiRenderPlaylistStats(stats) {
  var normalized = _guiNormalizeStats(stats);
  if (!normalized.length) return null;
  var wrap = document.createElement('div');
  wrap.className = 'gui-playlist-stats';
  normalized.forEach(function(stat) {
    var node = document.createElement('div');
    node.className = 'gui-playlist-stat';
    node.innerHTML =
      '<div class="gui-playlist-stat-value">' + escHtml(stat.value != null ? stat.value : '') + '</div>' +
      (stat.label != null ? '<div class="gui-playlist-stat-label">' + escHtml(stat.label) + '</div>' : '') +
      (stat.trend != null ? '<div class="gui-playlist-stat-trend ' + (stat.trendDir === 'down' ? 'down' : stat.trendDir === 'up' ? 'up' : '') + '">' + escHtml(stat.trend) + '</div>' : '');
    wrap.appendChild(node);
  });
  return wrap;
}

function _guiNormalizeFacts(facts) {
  if (!facts) return [];
  return (Array.isArray(facts) ? facts : [facts]).map(function(fact, i) {
    if (typeof fact === 'string') return { id: 'fact-' + i, text: fact };
    return Object.assign({ id: 'fact-' + i }, fact || {});
  }).filter(function(fact) { return fact.title || fact.text || fact.body; });
}

function _guiRenderPlaylistFacts(facts, store, stateBase) {
  var normalized = _guiNormalizeFacts(facts);
  if (!normalized.length) return null;
  var wrap = document.createElement('div');
  wrap.className = 'gui-playlist-facts';
  normalized.forEach(function(fact, i) {
    var factId = String(fact.id || fact.title || i).replace(/[^A-Za-z0-9_-]/g, '_');
    var dismissPath = stateBase + '/dismissedFacts/' + factId;
    if (fact.dismissible !== false && store.get(dismissPath)) return;

    var card = document.createElement('div');
    card.className = 'gui-playlist-fact';
    var content = document.createElement('div');
    content.className = 'gui-playlist-fact-content';
    content.innerHTML =
      (fact.title ? '<div class="gui-playlist-fact-title">' + escHtml(fact.title) + '</div>' : '') +
      '<div class="gui-playlist-fact-text">' + escHtml(fact.text || fact.body || '') + '</div>';
    card.appendChild(content);

    if (fact.dismissible !== false) {
      var btn = document.createElement('button');
      btn.className = 'gui-playlist-fact-dismiss';
      btn.title = 'Dismiss fact';
      btn.innerHTML = '<i class="ti ti-x"></i>';
      btn.addEventListener('click', function(e) {
        e.stopPropagation();
        // Persist dismissal without notifying subscribers, then remove just this
        // card. A full store.set() would re-render the player and reload the
        // currently-playing media — so we update the DOM in place instead.
        if (typeof store.setQuiet === 'function') store.setQuiet(dismissPath, true);
        else store.set(dismissPath, true);
        if (card.parentNode) card.parentNode.removeChild(card);
        if (wrap.childNodes.length === 0 && wrap.parentNode) wrap.parentNode.removeChild(wrap);
      });
      card.appendChild(btn);
    }
    wrap.appendChild(card);
  });
  return wrap.childNodes.length ? wrap : null;
}

function _guiBuildMediaFallback(type) {
  var fallback = document.createElement('div');
  fallback.className = 'gui-playlist-thumb-icon';
  fallback.innerHTML = '<i class="ti ' + _guiMediaIcon(type) + '"></i>';
  return fallback;
}

var _guiVideoThumbCache = Object.create(null);

function _guiCaptureVideoThumbnail(src) {
  return new Promise(function(resolve, reject) {
    if (!src) { reject(new Error('Missing video source')); return; }
    var video = document.createElement('video');
    var settled = false;
    var timer = setTimeout(function() { finish(null); }, 8000);

    function cleanup() {
      clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onloadeddata = null;
      video.onseeked = null;
      video.onerror = null;
      video.removeAttribute('src');
      try { video.load(); } catch (_) {}
    }

    function finish(value) {
      if (settled) return;
      settled = true;
      cleanup();
      if (value) resolve(value);
      else reject(new Error('Unable to capture video thumbnail'));
    }

    function drawFrame() {
      try {
        var w = video.videoWidth || 640;
        var h = video.videoHeight || 360;
        if (!w || !h) { finish(null); return; }
        var canvas = document.createElement('canvas');
        var maxW = 480;
        var scale = Math.min(1, maxW / w);
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        var ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        finish(canvas.toDataURL('image/jpeg', 0.78));
      } catch (_) {
        finish(null);
      }
    }

    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.onerror = function() { finish(null); };
    video.onseeked = drawFrame;
    video.onloadeddata = function() {
      if (video.readyState >= 2 && (!isFinite(video.duration) || video.currentTime > 0)) drawFrame();
    };
    video.onloadedmetadata = function() {
      var duration = isFinite(video.duration) ? video.duration : 0;
      var target = duration > 1 ? Math.min(3, Math.max(0.25, duration * 0.08)) : 0;
      if (target > 0 && Math.abs(video.currentTime - target) > 0.05) {
        try { video.currentTime = target; }
        catch (_) { drawFrame(); }
      } else {
        drawFrame();
      }
    };
    video.src = src;
    try { video.load(); } catch (_) {}
  });
}

function _guiBuildVideoThumbnail(src, type) {
  if (!src) return _guiBuildMediaFallback(type);
  var cached = _guiVideoThumbCache[src];
  if (typeof cached === 'string') {
    var img = document.createElement('img');
    img.className = 'gui-playlist-thumb';
    img.src = cached;
    img.alt = '';
    return img;
  }

  var thumb = document.createElement('div');
  thumb.className = 'gui-playlist-thumb gui-playlist-video-thumb';
  thumb.innerHTML = '<i class="ti ' + _guiMediaIcon(type) + '"></i>';

  function apply(dataUrl) {
    if (!dataUrl) return;
    thumb.classList.add('ready');
    thumb.style.backgroundImage = 'url("' + dataUrl + '")';
    thumb.innerHTML = '';
  }

  if (cached && typeof cached.then === 'function') {
    cached.then(apply).catch(function(){});
  } else if (cached !== null) {
    _guiVideoThumbCache[src] = _guiCaptureVideoThumbnail(src).then(function(dataUrl) {
      _guiVideoThumbCache[src] = dataUrl;
      return dataUrl;
    }).catch(function(err) {
      _guiVideoThumbCache[src] = null;
      throw err;
    });
    _guiVideoThumbCache[src].then(apply).catch(function(){});
  }

  return thumb;
}

function _guiMediaIcon(type) {
  if (type === 'youtube' || type === 'video') return 'ti-video';
  if (type === 'audio') return 'ti-music';
  if (type === 'image') return 'ti-photo';
  return 'ti-file';
}

// ── "Ask about this" helpers ─────────────────────────────────────────────
function _guiAskAbout(prompt) {
  var inp = document.getElementById('msg-input');
  if (!inp) return;
  inp.value = prompt;
  inp.dispatchEvent(new Event('input')); // trigger auto-resize
  inp.focus();
  inp.setSelectionRange(prompt.length, prompt.length);
}
function _guiMakeAskBtn(getPrompt, title) {
  var btn = document.createElement('button');
  btn.className = 'gui-ask-btn';
  btn.title = title || 'Ask about this';
  btn.innerHTML = '<i class="ti ti-message-circle"></i>';
  btn.addEventListener('click', function(e) {
    e.stopPropagation();
    _guiAskAbout(typeof getPrompt === 'function' ? getPrompt() : getPrompt);
  });
  return btn;
}

function _guiBuildMediaEl(src, type, opts) {
  opts = opts || {};
  // Proxy any local path through the server — the renderer can't load file:// or bare /abs/paths
  if (src) {
    if (src.startsWith('file://')) {
      src = '/api/serve-media?path=' + encodeURIComponent(src.replace(/^file:\/\//, ''));
    } else if (/^~\//.test(src) || (/^\/[^/]/.test(src) && !/^\/api\//.test(src))) {
      // bare absolute path (/Users/... or ~/...) — but NOT an existing /api/... route
      src = '/api/serve-media?path=' + encodeURIComponent(src);
    }
  }
  if (type === 'youtube') {
    var ytId = _guiExtractYouTubeId(src || '');
    if (!ytId) return document.createTextNode('(invalid YouTube URL)');
    var iframe = document.createElement('iframe');
    iframe.className = 'gui-player-iframe';
    iframe.src = 'https://www.youtube-nocookie.com/embed/' + ytId + (opts.autoplay ? '?autoplay=1' : '');
    iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture';
    iframe.allowFullscreen = true;
    iframe.setAttribute('frameborder', '0');
    return iframe;
  } else if (type === 'audio') {
    var audioWrap = document.createElement('div');
    var audio = document.createElement('audio');
    audio.controls = true;
    audio.className = 'gui-player-audio';
    if (opts.autoplay) audio.autoplay = true;
    if (opts.onEnded) audio.addEventListener('ended', opts.onEnded);
    var errorBox = document.createElement('div');
    errorBox.className = 'gui-alert gui-alert-warning';
    errorBox.setAttribute('role', 'status');
    errorBox.hidden = true;
    var errorText = document.createElement('p');
    var resolveBtn = document.createElement('button');
    resolveBtn.type = 'button';
    resolveBtn.className = 'gui-btn';
    resolveBtn.textContent = 'Find playable audio';
    resolveBtn.addEventListener('click', function() {
      _genUiDispatch('send_prompt', {
        text: 'Retrieve a fresh playable audio URL for ' + (opts.alt || 'this track') +
          ' using the connected provider\'s read-only retrieval tool, then render it in the audio player here. ' +
          'Do not invent a CDN URL or use a paid download without asking. Original source: ' + src
      });
    });
    errorBox.appendChild(errorText);
    errorBox.appendChild(resolveBtn);
    function showAudioError(message) {
      errorText.textContent = message;
      errorBox.hidden = false;
    }
    audio.addEventListener('error', function() {
      showAudioError('Audio could not be loaded. The source may have expired, require sign-in, or not be a playable audio file.');
    });
    audio.addEventListener('loadedmetadata', function() { errorBox.hidden = true; });
    if (/^https?:\/\/(?:www\.)?suno\.com\/song(?:\/|[?#]|$)/i.test(src || '')) {
      audio.hidden = true;
      showAudioError('This is a Suno song page, not an audio stream. Retrieve the track\'s playable audio URL to play it here.');
    } else if (src) {
      audio.src = src;
    } else {
      audio.hidden = true;
      showAudioError('No playable audio URL was provided.');
    }
    audioWrap.appendChild(audio);
    audioWrap.appendChild(errorBox);
    return audioWrap;
  } else if (type === 'image') {
    var img = document.createElement('img');
    img.className = 'gui-player-image';
    _guiAttachImageFallback(img);
    img.src = _guiResolveImageUrl(src || '');
    img.alt = opts.alt || '';
    img.style.maxWidth = '100%';
    return img;
  } else {
    var video = document.createElement('video');
    video.controls = true;
    video.className = 'gui-player-video';
    if (src) video.src = src;
    if (opts.poster) video.poster = opts.poster;
    if (opts.autoplay) video.autoplay = true;
    if (opts.onEnded) video.addEventListener('ended', opts.onEnded);
    return video;
  }
}

// ── Component renderers ───────────────────────────────────────────────────

var _genUiComponents = {

  Card: function(el, props, children, store) {
    var div = document.createElement('div');
    div.className = 'gui-card';
    if (props.title) {
      var h = document.createElement('div');
      h.className = 'gui-card-title';
      h.textContent = props.title;
      div.appendChild(h);
    }
    if (props.description) {
      var d = document.createElement('div');
      d.className = 'gui-card-desc';
      d.textContent = props.description;
      div.appendChild(d);
    }
    children.forEach(function(c) { div.appendChild(c); });
    return div;
  },

  Stack: function(el, props, children, store) {
    var div = document.createElement('div');
    var dir = props.direction === 'horizontal' ? 'row' : 'column';
    div.className = 'gui-stack gui-stack-' + dir;
    if (props.gap) div.style.gap = typeof props.gap === 'number' ? props.gap + 'px' : props.gap;
    if (props.align) div.style.alignItems = props.align;
    if (props.justify) div.style.justifyContent = props.justify;
    if (props.wrap) div.style.flexWrap = 'wrap';
    children.forEach(function(c) { div.appendChild(c); });
    return div;
  },

  Grid: function(el, props, children, store) {
    var div = document.createElement('div');
    div.className = 'gui-grid';
    // columns accepts:
    //   number          → N equal columns ("repeat(N, 1fr)")
    //   number[]        → "<n>fr <n>fr ..." (relative widths, e.g. [2,1])
    //   string[]        → verbatim track list (e.g. ["240px","1fr","1fr"])
    // Any non-finite/non-positive entry falls back to "1fr".
    function _trackList(spec) {
      if (Array.isArray(spec) && spec.length > 0) {
        return spec.map(function(t) {
          if (typeof t === 'number' && isFinite(t) && t > 0) return t + 'fr';
          if (typeof t === 'string' && /^[a-z0-9.%()\-\s]+$/i.test(t)) return t;
          return '1fr';
        }).join(' ');
      }
      var n = parseInt(spec, 10);
      if (!isFinite(n) || n < 1) n = 2;
      return 'repeat(' + n + ', 1fr)';
    }
    div.style.gridTemplateColumns = _trackList(props.columns);
    if (props.rows != null) div.style.gridTemplateRows = _trackList(props.rows);
    if (props.gap) div.style.gap = typeof props.gap === 'number' ? props.gap + 'px' : props.gap;
    children.forEach(function(c) { div.appendChild(c); });
    return div;
  },

  Heading: function(el, props, children, store) {
    var level = Math.min(6, Math.max(1, parseInt(props.level) || 2));
    var h = document.createElement('h' + level);
    h.className = 'gui-heading gui-heading-' + level;
    h.textContent = props.text || '';
    return h;
  },

  Text: function(el, props, children, store) {
    var p = document.createElement('p');
    p.className = 'gui-text';
    if (props.muted) p.classList.add('gui-text-muted');
    if (props.strong) p.classList.add('gui-text-strong');
    if (props.small) p.classList.add('gui-text-small');
    if (props.code) {
      var code = document.createElement('code');
      code.className = 'gui-inline-code';
      code.textContent = props.text || '';
      p.appendChild(code);
    } else {
      p.textContent = props.text || '';
    }
    return p;
  },

  Badge: function(el, props, children, store) {
    var span = document.createElement('span');
    var variant = props.variant || 'default';
    var label = String(props.label || props.text || '');
    if (/\b(?:verified|verification passed|checks? passed|tests? passed)\b/i.test(label)) {
      variant = 'default';
      label = 'Model claim: ' + label;
    }
    span.className = 'gui-badge gui-badge-' + variant;
    span.textContent = label;
    return span;
  },

  Icon: function(el, props, children, store) {
    // Tabler glyph wrapper. `name` is the suffix after `ti-`
    // (e.g. {name:"calendar"} → <i class="ti ti-calendar">).
    // Strips any `ti-` prefix the model might have included.
    var raw = String(props.name || props.icon || '').trim().replace(/^ti-/, '');
    // Whitelist allowed chars to keep CSS class injection impossible.
    var safe = raw.replace(/[^a-z0-9-]/gi, '');
    var i = document.createElement('i');
    i.className = 'ti ti-' + (safe || 'point');
    i.classList.add('gui-icon');
    if (props.size != null) {
      var sz = typeof props.size === 'number' ? props.size + 'px' : String(props.size);
      i.style.fontSize = sz;
    }
    if (props.color) i.style.color = String(props.color);
    if (props.title) i.title = String(props.title);
    return i;
  },

  Stat: function(el, props, children, store) {
    var div = document.createElement('div');
    div.className = 'gui-stat';
    var val = props.value != null ? String(props.value) : '';
    // Format
    if (props.format === 'currency' && !isNaN(parseFloat(val))) {
      val = '$' + parseFloat(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    } else if (props.format === 'percent') {
      val = val + '%';
    } else if (props.format === 'number' && !isNaN(parseFloat(val))) {
      val = parseFloat(val).toLocaleString();
    }
    div.innerHTML =
      '<div class="gui-stat-value">' + escHtml(val) + '</div>' +
      '<div class="gui-stat-label">' + escHtml(props.label || '') + '</div>';
    if (props.trend) {
      var up = props.trend > 0;
      div.innerHTML += '<div class="gui-stat-trend ' + (up ? 'up' : 'down') + '">' +
        '<i class="ti ti-trending-' + (up ? 'up' : 'down') + '"></i> ' +
        escHtml(String(Math.abs(props.trend))) + '%</div>';
    }
    // Optional sparkline: props.series = [n,n,n,...] — inline SVG path under the value.
    // Width auto-fills card; height fixed at 32px. Trend color drives stroke.
    if (Array.isArray(props.series) && props.series.length > 1) {
      var nums = props.series.map(function(n) { return Number(n); })
                              .filter(function(n) { return isFinite(n); });
      if (nums.length > 1) {
        var w = 140, h = 32, pad = 2;
        var min = Math.min.apply(null, nums);
        var max = Math.max.apply(null, nums);
        var range = max - min || 1;
        var step = (w - pad * 2) / (nums.length - 1);
        var pts = nums.map(function(v, i) {
          var x = pad + i * step;
          var y = pad + (h - pad * 2) * (1 - (v - min) / range);
          return x.toFixed(1) + ',' + y.toFixed(1);
        }).join(' ');
        var dirUp = nums[nums.length - 1] >= nums[0];
        var stroke = props.trend != null
          ? (props.trend > 0 ? 'var(--success)' : 'var(--error)')
          : (dirUp ? 'var(--success)' : 'var(--error)');
        div.insertAdjacentHTML(
          'beforeend',
          '<svg class="gui-stat-spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true">' +
            '<polyline fill="none" stroke="' + stroke + '" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" points="' + pts + '"/>' +
          '</svg>'
        );
      }
    }
    return div;
  },

  Alert: function(el, props, children, store) {
    var div = document.createElement('div');
    var variant = props.variant || props.type || 'info';
    div.className = 'gui-alert gui-alert-' + variant;
    var icons = { info: 'ti-info-circle', success: 'ti-circle-check', warning: 'ti-alert-triangle', error: 'ti-alert-circle' };
    div.innerHTML = '<i class="ti ' + (icons[variant] || 'ti-info-circle') + ' gui-alert-icon"></i>' +
      '<div class="gui-alert-body">' +
        (props.title ? '<div class="gui-alert-title">' + escHtml(props.title) + '</div>' : '') +
        (props.message ? '<div class="gui-alert-msg">' + escHtml(props.message) + '</div>' : '') +
      '</div>';
    children.forEach(function(c) { div.appendChild(c); });
    return div;
  },

  Button: function(el, props, children, store) {
    var btn = document.createElement('button');
    var variant = props.variant || 'default';
    btn.className = 'gui-btn gui-btn-' + variant;

    // Paint disabled/loading/label from a resolved props snapshot.
    var paint = function(p) {
      btn.disabled = !!(p.disabled || p.loading);
      if (p.loading) {
        btn.innerHTML = '<i class="ti ti-loader-2 gui-spin"></i> ' + escHtml(p.label || '');
      } else if (p.icon) {
        btn.innerHTML = '<i class="ti ' + escHtml(p.icon) + '"></i> ' + escHtml(p.label || '');
      } else {
        btn.textContent = p.label || p.text || 'Button';
      }
    };
    paint(props);

    // Keep disabled/label/loading reactive to state. The tree renders once, so
    // a Button whose `disabled` is bound to state (e.g. a quiz "Check answer"
    // button that should enable once a RadioGroup writes the selected option)
    // would otherwise stay frozen at its render-time value. Re-resolve on every
    // state change when any of these props is a dynamic expression.
    var rawProps = (el && el.props) || {};
    var dynamicKeys = ['disabled', 'loading', 'label', 'text', 'icon'];
    var hasDynamic = dynamicKeys.some(function(k) {
      return rawProps[k] && typeof rawProps[k] === 'object';
    });
    if (hasDynamic) {
      store.subscribe(function() { paint(_genUiProps(rawProps, store)); });
    }

    if (props.action) {
      btn.addEventListener('click', function() {
        // Re-resolve actionParams from the RAW spec at click time, not the
        // render-time snapshot. Lets a Submit button read whatever is in
        // form state right now (Input/Checkbox/etc. with $bindState).
        var rawParams = (el && el.props && el.props.actionParams) || {};
        var freshParams = _genUiResolve(rawParams, store) || {};
        _genUiDispatch(props.action, freshParams, store, null);
      });
    }
    return btn;
  },

  Divider: function(el, props, children, store) {
    var hr = document.createElement('hr');
    hr.className = 'gui-divider';
    if (props.label) {
      var wrap = document.createElement('div');
      wrap.className = 'gui-divider-labeled';
      wrap.innerHTML = '<span>' + escHtml(props.label) + '</span>';
      return wrap;
    }
    return hr;
  },

  KeyValue: function(el, props, children, store) {
    var div = document.createElement('div');
    div.className = 'gui-kv';
    div.innerHTML =
      '<span class="gui-kv-key">' + escHtml(props.key || props.label || '') + '</span>' +
      '<span class="gui-kv-value">' + escHtml(props.value != null ? String(props.value) : '') + '</span>';
    return div;
  },

  Table: function(el, props, children, store) {
    var wrap = document.createElement('div');
    wrap.className = 'gui-table-wrap';
    var tbl = document.createElement('table');
    tbl.className = 'gui-table';
    if (props.columns && Array.isArray(props.columns)) {
      var thead = document.createElement('thead');
      var tr = document.createElement('tr');
      props.columns.forEach(function(col) {
        var th = document.createElement('th');
        th.textContent = typeof col === 'string' ? col : (col.header || col.label || '');
        if (col.width) th.style.width = col.width;
        if (col.align) th.style.textAlign = col.align;
        tr.appendChild(th);
      });
      thead.appendChild(tr);
      tbl.appendChild(thead);
    }
    if (props.rows && Array.isArray(props.rows)) {
      var tbody = document.createElement('tbody');
      props.rows.forEach(function(row) {
        var tr2 = document.createElement('tr');
        (Array.isArray(row) ? row : Object.values(row)).forEach(function(cell, ci) {
          var td = document.createElement('td');
          if (props.columns && props.columns[ci] && props.columns[ci].align) td.style.textAlign = props.columns[ci].align;
          td.textContent = cell != null ? String(cell) : '';
          tr2.appendChild(td);
        });
        tbody.appendChild(tr2);
      });
      tbl.appendChild(tbody);
    }
    wrap.appendChild(tbl);
    return wrap;
  },

  List: function(el, props, children, store) {
    var tag = props.ordered ? 'ol' : 'ul';
    var list = document.createElement(tag);
    list.className = 'gui-list' + (props.ordered ? ' gui-list-ordered' : '');
    var items = props.items || [];
    items.forEach(function(item) {
      var li = document.createElement('li');
      li.textContent = typeof item === 'string' ? item : (item.label || item.text || JSON.stringify(item));
      if (typeof item === 'object' && item.description) {
        var sub = document.createElement('span');
        sub.className = 'gui-list-desc';
        sub.textContent = item.description;
        li.appendChild(sub);
      }
      list.appendChild(li);
    });
    children.forEach(function(c) { list.appendChild(c); });
    return list;
  },

  Progress: function(el, props, children, store) {
    var div = document.createElement('div');
    div.className = 'gui-progress-wrap';
    var pct = Math.min(100, Math.max(0, parseFloat(props.value) || 0));
    var label = props.label || '';
    var showPct = props.showPercent !== false;
    if (label) {
      div.innerHTML = '<div class="gui-progress-header"><span>' + escHtml(label) + '</span>' +
        (showPct ? '<span>' + pct + '%</span>' : '') + '</div>';
    }
    var bar = document.createElement('div');
    bar.className = 'gui-progress-bar';
    var fill = document.createElement('div');
    fill.className = 'gui-progress-fill';
    fill.style.width = pct + '%';
    var variant = props.variant || 'default';
    if (variant !== 'default') fill.classList.add('gui-progress-' + variant);
    bar.appendChild(fill);
    div.appendChild(bar);
    return div;
  },

  Code: function(el, props, children, store) {
    var lang = props.language || props.lang || '';
    var pre = document.createElement('pre');
    pre.className = 'gui-code-block';
    var code = document.createElement('code');
    code.className = lang ? 'language-' + lang : '';
    var raw = props.code || props.content || '';
    try {
      if (lang && typeof hljs !== 'undefined' && hljs.getLanguage(lang)) {
        code.innerHTML = hljs.highlight(raw, { language: lang }).value;
      } else if (typeof hljs !== 'undefined') {
        code.innerHTML = hljs.highlightAuto(raw).value;
      } else {
        code.textContent = raw;
      }
    } catch(_) { code.textContent = raw; }
    pre.appendChild(code);
    return pre;
  },

  Image: function(el, props, children, store) {
    var src = props.src ? String(props.src).trim() : '';
    var usable = src &&
      /^https?:\/\/|^data:image\//i.test(src) &&
      !_guiIsPlaceholderMediaValue(src) &&
      !_guiIsEphemeralImageUrl(src) &&
      !/(^|\/\/)(via\.placeholder|placehold|placekitten|placeimg|dummyimage|loremflickr|picsum\.photos\/id\/0)/i.test(src);
    if (!usable) {
      // No real image — render nothing rather than a broken grey placeholder box.
      var empty = document.createElement('span');
      empty.style.display = 'none';
      return empty;
    }
    var img = document.createElement('img');
    img.className = 'gui-image';
    img.alt = props.alt || '';
    _guiAttachImageFallback(img);
    img.src = _guiResolveImageUrl(src);
    if (props.width) img.style.width = typeof props.width === 'number' ? props.width + 'px' : props.width;
    if (props.height) img.style.height = typeof props.height === 'number' ? props.height + 'px' : props.height;
    img.style.maxWidth = '100%';

    // Clickable images: support either a plain link (`href`/`url`/`link`) or a
    // gen-ui `action` (setState/send_prompt/open_url/etc). Lets images act like
    // Buttons — e.g. tapping a product image in a price-comparison to select it
    // or to open the product page. Without this, gen-ui images are inert.
    var rawHref = props.href || props.url || props.link;
    var href = (typeof rawHref === 'string' && /^https?:\/\//i.test(rawHref.trim())) ? rawHref.trim() : '';
    var hasAction = !!props.action;
    if (!href && !hasAction) return img;

    var link = document.createElement('a');
    link.className = 'gui-image-link';
    img.classList.add('gui-image-clickable');
    if (href && !hasAction) {
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    } else {
      link.href = '#';
    }
    link.appendChild(img);
    link.addEventListener('click', function(e) {
      // Re-resolve actionParams from the RAW spec at click time (like Button),
      // so an image can read current form/selection state via $bindState.
      if (hasAction) {
        e.preventDefault();
        var rawParams = (el && el.props && el.props.actionParams) || {};
        var freshParams = _genUiResolve(rawParams, store) || {};
        _genUiDispatch(props.action, freshParams, store, null);
      } else if (href) {
        // Route through window.open for consistent Electron new-window behavior.
        e.preventDefault();
        window.open(href, '_blank', 'noopener');
      }
    });
    return link;
  },

  SVG: function(el, props, children, store) {
    var wrap = document.createElement('div');
    wrap.className = 'gui-svg-wrap';
    if (props.width) wrap.style.width = typeof props.width === 'number' ? props.width + 'px' : props.width;
    if (props.height) wrap.style.height = typeof props.height === 'number' ? props.height + 'px' : props.height;
    wrap.style.maxWidth = '100%';
    var markup = props.markup || props.svg || '';
    if (!markup) {
      wrap.textContent = '(no SVG markup)';
      return wrap;
    }
    // Sanitize: strip <script> tags and on* event attributes
    var safe = markup
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/\bon\w+\s*=\s*(["'])[^\1]*?\1/gi, '')
      .replace(/\bon\w+\s*=\s*[^\s>\/]+/gi, '')
      .replace(/href\s*=\s*(["'])javascript:[^\1]*?\1/gi, 'href="#"')
      .replace(/xlink:href\s*=\s*(["'])javascript:[^\1]*?\1/gi, 'xlink:href="#"');
    // Force viewBox/width/height overrides if provided
    if (props.viewBox || props.width || props.height) {
      safe = safe.replace(/<svg(\s[^>]*)?>/, function(m, attrs) {
        var a = attrs || '';
        if (props.viewBox) a = a.replace(/viewBox\s*=\s*(["'])[^\1]*?\1/i, '') + ' viewBox="' + props.viewBox + '"';
        if (props.width)   a = a.replace(/\bwidth\s*=\s*(["'])[^\1]*?\1/i, '') + ' width="' + (typeof props.width === 'number' ? props.width + 'px' : props.width) + '"';
        if (props.height)  a = a.replace(/\bheight\s*=\s*(["'])[^\1]*?\1/i, '') + ' height="' + (typeof props.height === 'number' ? props.height + 'px' : props.height) + '"';
        return '<svg' + a + '>';
      });
    }
    wrap.innerHTML = safe;
    // Ensure the inline SVG scales to container
    var svgEl = wrap.querySelector('svg');
    if (svgEl) {
      svgEl.style.maxWidth = '100%';
      svgEl.style.height = 'auto';
      svgEl.style.display = 'block';
    }
    return wrap;
  },

  Select: function(el, props, children, store) {
    var wrap = document.createElement('div');
    wrap.className = 'gui-select-wrap';
    if (props.label) {
      var lbl = document.createElement('label');
      lbl.className = 'gui-select-label';
      lbl.textContent = props.label;
      wrap.appendChild(lbl);
    }
    var sel = document.createElement('select');
    sel.className = 'gui-select';
    var options = props.options || [];
    options.forEach(function(opt) {
      var o = document.createElement('option');
      if (typeof opt === 'string') { o.value = opt; o.textContent = opt; }
      else { o.value = opt.value != null ? opt.value : opt.label; o.textContent = opt.label || opt.value; }
      sel.appendChild(o);
    });
    // Bind to state
    if (props.value && props.value.$bindState) {
      var sp = props.value.$bindState;
      var initial = store.get(sp);
      if (initial != null) sel.value = String(initial);
      sel.addEventListener('change', function() { store.set(sp, sel.value); });
    } else if (props.value != null) {
      sel.value = String(props.value);
    }
    if (props.error) sel.classList.add('gui-field-invalid');
    wrap.appendChild(sel);
    if (props.error) {
      var errEl = document.createElement('div');
      errEl.className = 'gui-field-error';
      errEl.textContent = String(props.error);
      wrap.appendChild(errEl);
    } else if (props.hint) {
      var hintEl = document.createElement('div');
      hintEl.className = 'gui-field-hint';
      hintEl.textContent = String(props.hint);
      wrap.appendChild(hintEl);
    }
    return wrap;
  },

  Input: function(el, props, children, store) {
    var wrap = document.createElement('div');
    wrap.className = 'gui-input-wrap';
    if (props.label) {
      var lbl = document.createElement('label');
      lbl.className = 'gui-input-label';
      lbl.textContent = props.label;
      wrap.appendChild(lbl);
    }
    var inp = document.createElement('input');
    inp.className = 'gui-input';
    inp.type = props.type || 'text';
    inp.placeholder = props.placeholder || '';
    if (props.value && props.value.$bindState) {
      var sp = props.value.$bindState;
      inp.value = store.get(sp) != null ? String(store.get(sp)) : '';
      inp.addEventListener('input', function() { store.set(sp, inp.value); });
    } else if (props.value != null) {
      inp.value = String(props.value);
    }
    if (props.error) inp.classList.add('gui-field-invalid');
    wrap.appendChild(inp);
    if (props.error) {
      var errEl2 = document.createElement('div');
      errEl2.className = 'gui-field-error';
      errEl2.textContent = String(props.error);
      wrap.appendChild(errEl2);
    } else if (props.hint) {
      var hintEl2 = document.createElement('div');
      hintEl2.className = 'gui-field-hint';
      hintEl2.textContent = String(props.hint);
      wrap.appendChild(hintEl2);
    }
    return wrap;
  },

  Textarea: function(el, props, children, store) {
    // Multiline text input. {label, placeholder, rows, value, error, hint}
    var wrap = document.createElement('div');
    wrap.className = 'gui-input-wrap';
    if (props.label) {
      var lbl = document.createElement('label');
      lbl.className = 'gui-input-label';
      lbl.textContent = props.label;
      wrap.appendChild(lbl);
    }
    var ta = document.createElement('textarea');
    ta.className = 'gui-input gui-textarea';
    ta.placeholder = props.placeholder || '';
    ta.rows = parseInt(props.rows, 10) || 4;
    // Read raw spec value (not resolved props.value) to detect $bindState.
    var rawVal = el && el.props ? el.props.value : null;
    if (rawVal && rawVal.$bindState) {
      var sp = rawVal.$bindState;
      ta.value = store.get(sp) != null ? String(store.get(sp)) : '';
      ta.addEventListener('input', function() { store.set(sp, ta.value); });
    } else if (props.value != null) {
      ta.value = String(props.value);
    }
    if (props.error) ta.classList.add('gui-field-invalid');
    wrap.appendChild(ta);
    if (props.error) {
      var taErr = document.createElement('div');
      taErr.className = 'gui-field-error';
      taErr.textContent = String(props.error);
      wrap.appendChild(taErr);
    } else if (props.hint) {
      var taHint = document.createElement('div');
      taHint.className = 'gui-field-hint';
      taHint.textContent = String(props.hint);
      wrap.appendChild(taHint);
    }
    return wrap;
  },

  Checkbox: function(el, props, children, store) {
    // Single boolean. {label, value:$bindState, hint}
    var wrap = document.createElement('label');
    wrap.className = 'gui-check-wrap';
    var box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'gui-check';
    var rawVal = el && el.props ? el.props.value : null;
    if (rawVal && rawVal.$bindState) {
      var sp = rawVal.$bindState;
      box.checked = !!store.get(sp);
      box.addEventListener('change', function() { store.set(sp, box.checked); });
    } else {
      box.checked = !!props.value;
    }
    wrap.appendChild(box);
    if (props.label) {
      var lbl = document.createElement('span');
      lbl.className = 'gui-check-label';
      lbl.textContent = props.label;
      wrap.appendChild(lbl);
    }
    if (props.hint) {
      var hintEl = document.createElement('div');
      hintEl.className = 'gui-field-hint gui-check-hint';
      hintEl.textContent = String(props.hint);
      wrap.appendChild(hintEl);
    }
    return wrap;
  },

  RadioGroup: function(el, props, children, store) {
    // Single choice from a small set. Better UX than Select for 3-5 options.
    // {label, options:[strings | {label,value}], value:$bindState}
    var wrap = document.createElement('div');
    wrap.className = 'gui-radio-wrap';
    if (props.label) {
      var lbl = document.createElement('div');
      lbl.className = 'gui-input-label';
      lbl.textContent = props.label;
      wrap.appendChild(lbl);
    }
    var opts = Array.isArray(props.options) ? props.options : [];
    var rawVal = el && el.props ? el.props.value : null;
    var bindPath = rawVal && rawVal.$bindState ? rawVal.$bindState : null;
    // Unique name so multiple RadioGroups don't conflict.
    var groupName = 'gui-r-' + Math.random().toString(36).slice(2, 9);
    var current = bindPath ? store.get(bindPath) : props.value;
    opts.forEach(function(opt) {
      var optVal = typeof opt === 'string' ? opt : (opt.value != null ? opt.value : opt.label);
      var optLbl = typeof opt === 'string' ? opt : (opt.label != null ? opt.label : opt.value);
      var row = document.createElement('label');
      row.className = 'gui-radio-row';
      var r = document.createElement('input');
      r.type = 'radio';
      r.name = groupName;
      r.value = String(optVal);
      r.className = 'gui-radio';
      if (current != null && String(current) === String(optVal)) r.checked = true;
      if (bindPath) {
        r.addEventListener('change', function() {
          if (r.checked) store.set(bindPath, optVal);
        });
      }
      row.appendChild(r);
      var t = document.createElement('span');
      t.className = 'gui-radio-label';
      t.textContent = optLbl;
      row.appendChild(t);
      wrap.appendChild(row);
    });
    if (props.error) {
      var rerr = document.createElement('div');
      rerr.className = 'gui-field-error';
      rerr.textContent = String(props.error);
      wrap.appendChild(rerr);
    } else if (props.hint) {
      var rhint = document.createElement('div');
      rhint.className = 'gui-field-hint';
      rhint.textContent = String(props.hint);
      wrap.appendChild(rhint);
    }
    return wrap;
  },

  Slider: function(el, props, children, store) {
    // Numeric range input. {label, min, max, step, value:$bindState, showValue}
    var wrap = document.createElement('div');
    wrap.className = 'gui-input-wrap gui-slider-wrap';
    if (props.label) {
      var lbl = document.createElement('label');
      lbl.className = 'gui-input-label';
      lbl.textContent = props.label;
      wrap.appendChild(lbl);
    }
    var row = document.createElement('div');
    row.className = 'gui-slider-row';
    var s = document.createElement('input');
    s.type = 'range';
    s.className = 'gui-slider';
    s.min = props.min != null ? String(props.min) : '0';
    s.max = props.max != null ? String(props.max) : '100';
    s.step = props.step != null ? String(props.step) : '1';
    var rawVal = el && el.props ? el.props.value : null;
    var bindPath = rawVal && rawVal.$bindState ? rawVal.$bindState : null;
    var initial = bindPath ? store.get(bindPath) : props.value;
    if (initial != null) s.value = String(initial);
    var readout = document.createElement('span');
    readout.className = 'gui-slider-value';
    readout.textContent = s.value;
    if (bindPath) {
      s.addEventListener('input', function() {
        var n = parseFloat(s.value);
        store.set(bindPath, isFinite(n) ? n : s.value);
        readout.textContent = s.value;
      });
    } else {
      s.addEventListener('input', function() { readout.textContent = s.value; });
    }
    row.appendChild(s);
    if (props.showValue !== false) row.appendChild(readout);
    wrap.appendChild(row);
    if (props.hint) {
      var sh = document.createElement('div');
      sh.className = 'gui-field-hint';
      sh.textContent = String(props.hint);
      wrap.appendChild(sh);
    }
    return wrap;
  },

  Rating: function(el, props, children, store) {
    // Star rating display. {value, max=5, count?}
    // Half-star not supported — rounds to nearest int for visual.
    var max = Math.max(1, parseInt(props.max, 10) || 5);
    var raw = parseFloat(props.value);
    var val = isFinite(raw) ? Math.max(0, Math.min(max, raw)) : 0;
    var filled = Math.round(val);
    var wrap = document.createElement('div');
    wrap.className = 'gui-rating';
    var stars = document.createElement('span');
    stars.className = 'gui-rating-stars';
    for (var i = 0; i < max; i++) {
      var star = document.createElement('i');
      star.className = 'ti ' + (i < filled ? 'ti-star-filled gui-rating-on' : 'ti-star gui-rating-off');
      stars.appendChild(star);
    }
    wrap.appendChild(stars);
    if (props.showValue !== false && isFinite(raw)) {
      var num = document.createElement('span');
      num.className = 'gui-rating-value';
      num.textContent = (raw % 1 === 0 ? raw.toFixed(1) : String(raw));
      wrap.appendChild(num);
    }
    if (props.count != null) {
      var c = document.createElement('span');
      c.className = 'gui-rating-count';
      var n = parseFloat(props.count);
      var label = isFinite(n) ? '(' + n.toLocaleString() + ')' : '(' + String(props.count) + ')';
      c.textContent = label;
      wrap.appendChild(c);
    }
    return wrap;
  },

  Stepper: function(el, props, children, store) {
    // Discrete progress indicator. props.steps = [{label, done?, current?}, ...]
    // Use for shipping status, onboarding flows, multi-step wizards.
    var steps = Array.isArray(props.steps) ? props.steps : [];
    var wrap = document.createElement('div');
    wrap.className = 'gui-stepper';
    steps.forEach(function(s, i) {
      var item = document.createElement('div');
      item.className = 'gui-step';
      if (s && s.done) item.classList.add('gui-step-done');
      if (s && s.current) item.classList.add('gui-step-current');
      var dot = document.createElement('span');
      dot.className = 'gui-step-dot';
      // Show check inside done dots, number inside others.
      if (s && s.done) {
        dot.innerHTML = '<i class="ti ti-check"></i>';
      } else {
        dot.textContent = String(i + 1);
      }
      item.appendChild(dot);
      var lbl = document.createElement('span');
      lbl.className = 'gui-step-label';
      lbl.textContent = (s && s.label) || '';
      item.appendChild(lbl);
      wrap.appendChild(item);
      if (i < steps.length - 1) {
        var bar = document.createElement('span');
        bar.className = 'gui-step-bar';
        if (s && s.done) bar.classList.add('gui-step-bar-done');
        wrap.appendChild(bar);
      }
    });
    return wrap;
  },

  Tabs: function(el, props, children, store) {
    var wrap = document.createElement('div');
    wrap.className = 'gui-tabs';
    var tabs = props.tabs || [];
    var statePath = props.statePath || ('__tabs_' + Math.random().toString(36).slice(2));
    if (store.get(statePath) == null) store.set(statePath, tabs[0] && tabs[0].id || tabs[0] || '');
    var bar = document.createElement('div');
    bar.className = 'gui-tab-bar';
    var content = document.createElement('div');
    content.className = 'gui-tab-content';
    function render() {
      var active = store.get(statePath);
      bar.innerHTML = '';
      tabs.forEach(function(tab) {
        var id = typeof tab === 'string' ? tab : tab.id;
        var label = typeof tab === 'string' ? tab : (tab.label || tab.id);
        var btn = document.createElement('button');
        btn.className = 'gui-tab-btn' + (active === id ? ' active' : '');
        btn.textContent = label;
        btn.addEventListener('click', function() { store.set(statePath, id); });
        bar.appendChild(btn);
      });
      // show matching child
      Array.from(content.children).forEach(function(c, i) {
        var tabId = tabs[i] && (typeof tabs[i] === 'string' ? tabs[i] : tabs[i].id);
        c.style.display = tabId === active ? '' : 'none';
      });
    }
    // children map to tabs in order
    children.forEach(function(c) { content.appendChild(c); });
    store.subscribe(function() { render(); });
    render();
    wrap.appendChild(bar);
    wrap.appendChild(content);
    return wrap;
  },

  // ── Accordion ── collapsible sections; children map in order to titles ──
  Accordion: function(el, props, children, store) {
    var wrap = document.createElement('div');
    wrap.className = 'gui-accordion';
    var titles = props.titles || props.sections || props.items || [];
    var multiple = !!props.multiple;
    var open = {};
    children.forEach(function(_, i) {
      var t = titles[i];
      var def = (t && typeof t === 'object' && t.open) ||
                props.defaultOpen === i ||
                (Array.isArray(props.defaultOpen) && props.defaultOpen.indexOf(i) >= 0);
      if (def) open[i] = true;
    });
    var rows = [];
    children.forEach(function(child, i) {
      var t = titles[i];
      var title = typeof t === 'string' ? t : (t && (t.title || t.label)) || ('Section ' + (i + 1));
      var icon = t && typeof t === 'object' ? t.icon : '';
      var item = document.createElement('div');
      item.className = 'gui-accordion-item';
      var head = document.createElement('button');
      head.type = 'button';
      head.className = 'gui-accordion-head';
      head.innerHTML =
        (icon ? '<i class="ti ti-' + escHtml(icon) + ' gui-accordion-lead"></i>' : '') +
        '<span class="gui-accordion-title">' + escHtml(title) + '</span>' +
        '<i class="ti ti-chevron-down gui-accordion-chevron"></i>';
      var body = document.createElement('div');
      body.className = 'gui-accordion-body';
      var inner = document.createElement('div');
      inner.className = 'gui-accordion-inner';
      inner.appendChild(child);
      body.appendChild(inner);
      item.appendChild(head);
      item.appendChild(body);
      wrap.appendChild(item);
      rows.push({ item: item, head: head });
      head.addEventListener('click', function() {
        var wasOpen = !!open[i];
        if (!multiple) open = {};
        if (wasOpen) delete open[i]; else open[i] = true;
        sync();
      });
    });
    function sync() {
      rows.forEach(function(r, i) {
        var isOpen = !!open[i];
        r.item.classList.toggle('open', isOpen);
        r.head.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      });
    }
    sync();
    return wrap;
  },

  // ── Disclosure ── single block revealed by one button (e.g. "Show answer") ──
  Disclosure: function(el, props, children, store) {
    var wrap = document.createElement('div');
    wrap.className = 'gui-disclosure';
    var open = !!props.open;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gui-disclosure-btn';
    var body = document.createElement('div');
    body.className = 'gui-disclosure-body';
    var inner = document.createElement('div');
    inner.className = 'gui-disclosure-inner';
    children.forEach(function(c) { inner.appendChild(c); });
    body.appendChild(inner);
    function label() {
      return open
        ? (props.hideLabel || props.openLabel || 'Hide')
        : (props.label || props.showLabel || 'Show');
    }
    function sync() {
      wrap.classList.toggle('open', open);
      btn.innerHTML = '<i class="ti ti-chevron-' + (open ? 'down' : 'right') + '"></i>' +
        '<span>' + escHtml(label()) + '</span>';
    }
    btn.addEventListener('click', function() { open = !open; sync(); });
    sync();
    wrap.appendChild(btn);
    wrap.appendChild(body);
    return wrap;
  },

  // ── Carousel ── cycle through any child elements ──────────────────────
  Carousel: function(el, props, children, store) {
    if (!children.length) return document.createTextNode('');
    var wrap = document.createElement('div');
    wrap.className = 'gui-carousel';
    var sp = props.statePath || ('__carousel_' + Math.random().toString(36).slice(2));
    if (store.get(sp) == null) store.set(sp, 0);

    var track = document.createElement('div');
    track.className = 'gui-carousel-track';
    children.forEach(function(c) {
      var slide = document.createElement('div');
      slide.className = 'gui-carousel-slide';
      slide.appendChild(c);
      track.appendChild(slide);
    });

    var navRow = document.createElement('div');
    navRow.className = 'gui-carousel-nav';

    var prevBtn = document.createElement('button');
    prevBtn.className = 'gui-carousel-arrow';
    prevBtn.innerHTML = '<i class="ti ti-chevron-left"></i>';

    var dots = document.createElement('div');
    dots.className = 'gui-carousel-dots';

    var nextBtn = document.createElement('button');
    nextBtn.className = 'gui-carousel-arrow';
    nextBtn.innerHTML = '<i class="ti ti-chevron-right"></i>';

    function syncCarousel() {
      var idx = store.get(sp) || 0;
      var n = children.length;
      Array.from(track.children).forEach(function(s, i) { s.classList.toggle('active', i === idx); });
      dots.innerHTML = '';
      for (var i = 0; i < n; i++) {
        var dot = document.createElement('button');
        dot.className = 'gui-carousel-dot' + (i === idx ? ' active' : '');
        (function(i) { dot.addEventListener('click', function() { store.set(sp, i); }); })(i);
        dots.appendChild(dot);
      }
      prevBtn.disabled = !props.loop && idx === 0;
      nextBtn.disabled = !props.loop && idx === n - 1;
    }

    prevBtn.addEventListener('click', function() {
      var idx = store.get(sp) || 0, n = children.length;
      store.set(sp, props.loop ? (idx - 1 + n) % n : Math.max(0, idx - 1));
    });
    nextBtn.addEventListener('click', function() {
      var idx = store.get(sp) || 0, n = children.length;
      store.set(sp, props.loop ? (idx + 1) % n : Math.min(n - 1, idx + 1));
    });

    store.subscribe(syncCarousel);
    syncCarousel();

    navRow.appendChild(prevBtn);
    navRow.appendChild(dots);
    navRow.appendChild(nextBtn);
    wrap.appendChild(track);
    wrap.appendChild(navRow);
    return wrap;
  },

  // ── MediaPlayer ── YouTube / video / audio / image ────────────────────
  MediaPlayer: function(el, props, children, store) {
    var wrap = document.createElement('div');
    wrap.className = 'gui-player';
    var src  = props.src  || '';
    var type = props.type || _guiDetectMediaType(src);

    if (props.title) {
      var titleEl = document.createElement('div');
      titleEl.className = 'gui-player-title';
      var titleText = document.createElement('span');
      titleText.textContent = props.title;
      titleEl.appendChild(titleText);
      titleEl.appendChild(_guiMakeAskBtn(
        'Tell me about "' + props.title + '"',
        'Ask about this ' + (type === 'audio' ? 'audio' : type === 'image' ? 'image' : 'video')
      ));
      wrap.appendChild(titleEl);
    }

    var mediaWrap = document.createElement('div');
    mediaWrap.className = 'gui-player-media';
    mediaWrap.appendChild(_guiBuildMediaEl(src, type, {
      poster: props.poster,
      autoplay: props.autoplay,
      alt: props.alt || props.title
    }));
    wrap.appendChild(mediaWrap);
    return wrap;
  },

  // ── Playlist ── browsable list of video / audio / image items ─────────
  Playlist: function(el, props, children, store) {
    var items = props.items || [];
    if (!items.length) return document.createTextNode('(empty playlist)');

    var wrap    = document.createElement('div');
    wrap.className = 'gui-playlist';
    var sp      = props.statePath || ('__playlist_' + Math.random().toString(36).slice(2));
    var spList  = sp + '__list';   // tracks list open/closed
    if (store.get(sp)     == null) store.set(sp,     0);
    if (store.get(spList) == null) store.set(spList, true);

    // ── Header (title + hide/show toggle) ─────────────────────────────
    var toggleBtn = null;
    if (props.title) {
      var headerEl = document.createElement('div');
      headerEl.className = 'gui-playlist-header';
      var titleSpan = document.createElement('span');
      titleSpan.innerHTML = '<i class="ti ti-playlist"></i> ' + escHtml(props.title);
      headerEl.appendChild(titleSpan);
      toggleBtn = document.createElement('button');
      toggleBtn.className = 'gui-playlist-toggle';
      toggleBtn.title = 'Hide list';
      toggleBtn.innerHTML = '<i class="ti ti-chevron-up"></i>';
      toggleBtn.addEventListener('click', function() {
        store.set(spList, !store.get(spList));
      });
      // Ask about entire playlist
      var plAskBtn = _guiMakeAskBtn(function() {
        var titles = items.map(function(it) { return it.title || it.src || 'Untitled'; });
        return 'Tell me about the "' + props.title + '" playlist (' + items.length + ' items: ' + titles.slice(0, 5).map(function(t) { return '"' + t + '"'; }).join(', ') + (titles.length > 5 ? '…' : '') + ')';
      }, 'Ask about this playlist');
      plAskBtn.classList.add('gui-ask-btn-header');
      headerEl.appendChild(plAskBtn);
      headerEl.appendChild(toggleBtn);
      wrap.appendChild(headerEl);
    }

    var playerArea = document.createElement('div');
    playerArea.className = 'gui-playlist-player';

    var listArea = document.createElement('div');
    listArea.className = 'gui-playlist-list';

    // Controls live OUTSIDE the player area so they don't shift with media height
    var controlsEl = document.createElement('div');
    controlsEl.className = 'gui-playlist-controls gui-playlist-controls-footer';

    function getItemType(item) {
      return item.type || _guiDetectMediaType(item.src || '');
    }

    function renderPlayer(idx) {
      playerArea.innerHTML = '';
      var item = items[idx];
      if (!item) return;
      var type = getItemType(item);

      // Now-playing label
      var nowPlaying = document.createElement('div');
      nowPlaying.className = 'gui-playlist-now-playing';
      nowPlaying.innerHTML = '<i class="ti ' + _guiMediaIcon(type) + '"></i> ' + escHtml(item.title || item.src || '');
      playerArea.appendChild(nowPlaying);

      // Media element
      var mediaEl = _guiBuildMediaEl(item.src || '', type, {
        poster: item.poster,
        autoplay: idx > 0 || !!props.autoplay,
        alt: item.title,
        onEnded: function() {
          store.set(sp, (idx + 1) % items.length);
        }
      });
      playerArea.appendChild(mediaEl);

      if (props.showStats !== false) {
        var statsEl = _guiRenderPlaylistStats(item.stats || item.metrics || props.stats || props.metrics);
        if (statsEl) playerArea.appendChild(statsEl);
      }

      if (props.showFacts !== false) {
        var factsEl = _guiRenderPlaylistFacts(
          item.facts || item.additionalFacts || props.facts || props.additionalFacts,
          store,
          sp + '/item_' + idx
        );
        if (factsEl) playerArea.appendChild(factsEl);
      }

      // Rebuild controls content (the element itself stays fixed in the DOM)
      controlsEl.innerHTML = '';
      var prevBtn = document.createElement('button');
      prevBtn.className = 'gui-playlist-btn';
      prevBtn.innerHTML = '<i class="ti ti-chevron-left"></i>';
      prevBtn.title = 'Previous';
      (function(i) {
        prevBtn.addEventListener('click', function() {
          store.set(sp, (i - 1 + items.length) % items.length);
        });
      })(idx);
      var counter = document.createElement('span');
      counter.className = 'gui-playlist-counter';
      counter.textContent = (idx + 1) + ' / ' + items.length;
      var nextBtn = document.createElement('button');
      nextBtn.className = 'gui-playlist-btn';
      nextBtn.innerHTML = '<i class="ti ti-chevron-right"></i>';
      nextBtn.title = 'Next';
      (function(i) {
        nextBtn.addEventListener('click', function() {
          store.set(sp, (i + 1) % items.length);
        });
      })(idx);
      controlsEl.appendChild(prevBtn);
      controlsEl.appendChild(counter);
      controlsEl.appendChild(nextBtn);
    }

    function renderList() {
      var active = store.get(sp) || 0;
      listArea.innerHTML = '';
      items.forEach(function(item, i) {
        var row = document.createElement('div');
        row.className = 'gui-playlist-item' + (i === active ? ' active' : '');
        var type = getItemType(item);

        // Thumbnail
        var thumbEl;
        if (type === 'youtube') {
          var ytId = _guiExtractYouTubeId(item.src || '');
          var ytThumb = _guiSafeThumbnailUrl(item.thumbnail) || _guiYouTubeThumbnailUrl(ytId);
          if (ytId && ytThumb) {
            thumbEl = document.createElement('img');
            thumbEl.className = 'gui-playlist-thumb';
            thumbEl.src = ytThumb;
            thumbEl.alt = '';
            thumbEl.onerror = function() {
              var fallback = _guiBuildMediaFallback(type);
              if (this.parentNode) this.parentNode.replaceChild(fallback, this);
            };
          } else {
            thumbEl = _guiBuildMediaFallback(type);
          }
        } else if ((type === 'image' || item.thumbnail) && (_guiSafeThumbnailUrl(item.thumbnail) || !_guiIsPlaceholderMediaValue(item.src))) {
          thumbEl = document.createElement('img');
          thumbEl.className = 'gui-playlist-thumb';
          thumbEl.src = _guiResolveImageUrl(_guiSafeThumbnailUrl(item.thumbnail) || item.src);
          thumbEl.alt = '';
          thumbEl.onerror = function() {
            var fallback = _guiBuildMediaFallback(type);
            if (this.parentNode) this.parentNode.replaceChild(fallback, this);
          };
        } else if (type === 'video') {
          thumbEl = _guiBuildVideoThumbnail(item.src || '', type);
        } else {
          thumbEl = _guiBuildMediaFallback(type);
        }
        row.appendChild(thumbEl);

        var info = document.createElement('div');
        info.className = 'gui-playlist-item-info';
        info.innerHTML =
          '<div class="gui-playlist-item-title">' + escHtml(item.title || item.src || 'Untitled') + '</div>' +
          (item.description ? '<div class="gui-playlist-item-desc">' + escHtml(item.description) + '</div>' : '') +
          (item.duration    ? '<div class="gui-playlist-item-dur">'  + escHtml(item.duration)    + '</div>' : '');
        row.appendChild(info);

        // Ask button for individual item
        var askBtn = _guiMakeAskBtn(
          'Tell me about "' + (item.title || item.src || 'this item') + '"',
          'Ask about this item'
        );
        row.appendChild(askBtn);

        (function(i) { row.addEventListener('click', function(e) { if (!e.target.closest('.gui-ask-btn')) store.set(sp, i); }); })(i);
        listArea.appendChild(row);
      });
    }

    function syncListVisibility() {
      var open = store.get(spList) !== false;
      listArea.style.display = open ? '' : 'none';
      if (toggleBtn) {
        toggleBtn.querySelector('i').className = 'ti ' + (open ? 'ti-chevron-up' : 'ti-chevron-down');
        toggleBtn.title = open ? 'Hide list' : 'Show list';
      }
    }

    store.subscribe(function() {
      renderPlayer(store.get(sp) || 0);
      renderList();
      syncListVisibility();
    });

    renderPlayer(0);
    renderList();
    syncListVisibility();

    var body = document.createElement('div');
    var hasVideoItems = items.some(function(item) {
      var itemType = getItemType(item);
      return itemType === 'video' || itemType === 'youtube';
    });
    var layout = props.layout || (hasVideoItems ? 'side' : 'stack');
    body.className = 'gui-playlist-body' + (layout === 'side' ? ' side' : layout === 'grid' ? ' grid' : '');
    body.appendChild(playerArea);
    body.appendChild(listArea);
    wrap.appendChild(body);
    wrap.appendChild(controlsEl);
    return wrap;
  },

  // ── Charts (self-contained, no external libs) ─────────────────────────
  BarChart:    _guiChartRenderer(_guiBarChart),
  LineChart:   _guiChartRenderer(_guiLineChart, false),
  AreaChart:   _guiChartRenderer(_guiLineChart, true),
  PieChart:    _guiChartRenderer(_guiPieChart, false),
  DonutChart:  _guiChartRenderer(_guiPieChart, true),
  RadialChart: _guiChartRenderer(_guiRadialChart),
  Gauge:       _guiChartRenderer(_guiRadialChart),
  RadarChart:  _guiChartRenderer(_guiRadarChart),
  SpiderChart: _guiChartRenderer(_guiRadarChart),
  Heatmap:     _guiChartRenderer(_guiHeatmap),
  HeatMap:     _guiChartRenderer(_guiHeatmap),
  Sankey:      _guiChartRenderer(_guiSankey),
  SankeyChart: _guiChartRenderer(_guiSankey),
  ScatterChart: _guiChartRenderer(_guiScatterChart, false),
  BubbleChart: _guiChartRenderer(_guiScatterChart, true)
};

// ── Chart helpers ─────────────────────────────────────────────────────────
var _GUI_CHART_PALETTE = ['#6366f1', '#22c55e', '#3b82f6', '#f59e0b', '#ef4444', '#a855f7', '#14b8a6', '#ec4899'];
var _guiChartTooltipId = 0;
var _guiChartActiveTooltip = null;
var _guiChartEscapeBound = false;

function releaseGenUIResources(root) {
  if (_guiChartActiveTooltip && root.contains(_guiChartActiveTooltip.element)) _guiChartActiveTooltip.clear();
}

function _guiChartRenderer(render, variant) {
  return function(el, props, children, store) {
    return _guiChartInteractions(render(props, variant), props, store, el.props && el.props.actionParams);
  };
}

function _guiChartMark(wrap, data, label) {
  var index = wrap._guiChartPoints.length;
  wrap._guiChartPoints.push({ data: Object.assign({ index: index }, data), label: label });
  return ' data-gui-point="' + index + '"';
}

function _guiChartRenderKey(props) {
  var display = Object.assign({}, props);
  delete display.actionParams;
  return JSON.stringify(display);
}

function _guiChartInteractions(wrap, props, store, rawActionParams) {
  var marks = Array.from(wrap.querySelectorAll('[data-gui-point]'));
  if (!marks.length) return wrap;
  var points = wrap._guiChartPoints;
  var selected = null;
  var controller = { hide: hideTooltip, clear: clearSelection, element: wrap };
  if (!_guiChartEscapeBound) {
    document.addEventListener('keydown', function(event) {
      if (event.key === 'Escape' && _guiChartActiveTooltip) {
        event.preventDefault();
        _guiChartActiveTooltip.clear();
      }
    });
    _guiChartEscapeBound = true;
  }
  var tooltip = document.createElement('div');
  tooltip.className = 'gui-chart-tooltip';
  tooltip.id = 'gui-chart-tooltip-' + (++_guiChartTooltipId);
  tooltip.setAttribute('role', 'tooltip');
  tooltip.hidden = true;
  wrap.appendChild(tooltip);
  var hint = document.createElement('div');
  hint.className = 'gui-chart-hint';
  hint.id = tooltip.id + '-hint';
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', props.title || 'Interactive chart');
  wrap.setAttribute('aria-describedby', hint.id);
  var actionHints = {
    prefill_chat: 'Select a mark to prepare a follow-up.',
    send_prompt: 'Select a mark to send a follow-up.',
    open_url: 'Select a mark to open a link.',
    explore_into: 'Select a mark to explore details.',
    setState: 'Select a mark to update the view.',
    toggle_visible: 'Select a mark to show or hide related content.',
    copy_text: 'Select a mark to copy text.',
    open_artifact: 'Select a mark to open an artifact.',
  };
  hint.textContent = 'Hover or focus for values; use arrow keys to move. ' +
    (actionHints[props.action] || 'Select a mark to pin its values.');
  wrap.appendChild(hint);
  var selection = document.createElement('div');
  selection.className = 'gui-chart-selection';
  selection.hidden = true;
  var selectionText = document.createElement('span');
  selectionText.setAttribute('role', 'status');
  var clear = document.createElement('button');
  clear.type = 'button';
  clear.textContent = 'Clear selection';
  selection.appendChild(selectionText);
  selection.appendChild(clear);
  wrap.appendChild(selection);

  function sync() {
    var value = props.selectionStatePath ? store.get(props.selectionStatePath) : selected;
    var point = value && points[value.index];
    if (point && Object.keys(point.data).some(function(key) { return point.data[key] !== value[key]; })) point = null;
    marks.forEach(function(mark) {
      mark.setAttribute('aria-pressed', String(!!point && Number(mark.getAttribute('data-gui-point')) === value.index));
    });
    selection.hidden = !point;
    selectionText.textContent = point ? 'Selected: ' + point.label : '';
  }
  function hideTooltip() {
    tooltip.hidden = true;
    marks.forEach(function(mark) { mark.removeAttribute('aria-describedby'); });
    if (_guiChartActiveTooltip === controller) _guiChartActiveTooltip = null;
  }
  function showTooltip(mark, event) {
    if (_guiChartActiveTooltip && _guiChartActiveTooltip !== controller) _guiChartActiveTooltip.hide();
    _guiChartActiveTooltip = controller;
    var point = points[Number(mark.getAttribute('data-gui-point'))];
    tooltip.textContent = point.label;
    tooltip.hidden = false;
    marks.forEach(function(other) { other.removeAttribute('aria-describedby'); });
    mark.setAttribute('aria-describedby', tooltip.id);
    var bounds = wrap.getBoundingClientRect();
    var markBounds = mark.getBoundingClientRect();
    var x = event && event.clientX != null ? event.clientX : markBounds.left + markBounds.width / 2;
    var y = event && event.clientY != null ? event.clientY : markBounds.bottom;
    tooltip.style.left = Math.max(4, Math.min(x - bounds.left + 12, bounds.width - tooltip.offsetWidth - 4)) + 'px';
    tooltip.style.top = Math.max(4, Math.min(y - bounds.top + 12, bounds.height - tooltip.offsetHeight - 4)) + 'px';
  }
  function clearSelection() {
    selected = null;
    if (props.selectionStatePath) store.set(props.selectionStatePath, null);
    sync();
    hideTooltip();
  }
  function activate(mark) {
    selected = points[Number(mark.getAttribute('data-gui-point'))].data;
    if (props.selectionStatePath) store.set(props.selectionStatePath, selected);
    sync();
    if (props.action) {
      _genUiDispatch(props.action, _genUiProps(rawActionParams || {}, store), store, wrap);
    }
  }
  marks.forEach(function(mark, index) {
    var point = points[Number(mark.getAttribute('data-gui-point'))];
    mark.setAttribute('role', 'button');
    mark.setAttribute('tabindex', index === 0 ? '0' : '-1');
    mark.setAttribute('aria-label', point.label);
    mark.querySelectorAll('title').forEach(function(title) { title.remove(); });
    mark.addEventListener('pointerenter', function(event) { showTooltip(mark, event); });
    mark.addEventListener('pointermove', function(event) { showTooltip(mark, event); });
    mark.addEventListener('focus', function() {
      marks.forEach(function(other) { other.setAttribute('tabindex', other === mark ? '0' : '-1'); });
      showTooltip(mark);
    });
    mark.addEventListener('click', function() { activate(mark); });
    mark.addEventListener('keydown', function(event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activate(mark);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        clearSelection();
      } else if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].indexOf(event.key) >= 0) {
        event.preventDefault();
        var visible = marks.filter(function(other) { return other.getClientRects().length > 0; });
        var current = visible.indexOf(mark);
        var next = event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1
          : (current + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + visible.length) % visible.length;
        if (visible[next]) visible[next].focus();
      }
    });
  });
  clear.addEventListener('click', function() {
    clearSelection();
    var first = marks.find(function(mark) { return mark.getClientRects().length > 0; });
    if (first) first.focus();
  });
  wrap.addEventListener('pointerleave', function() {
    if (!wrap.contains(document.activeElement)) hideTooltip();
  });
  wrap.addEventListener('focusout', function(event) {
    if (!wrap.contains(event.relatedTarget)) hideTooltip();
  });
  wrap.querySelectorAll('[data-gui-series-toggle]').forEach(function(button) {
    button.addEventListener('click', function() {
      var index = button.getAttribute('data-gui-series-toggle');
      var visible = button.getAttribute('aria-pressed') !== 'true';
      button.setAttribute('aria-pressed', String(visible));
      wrap.querySelectorAll('[data-gui-series="' + index + '"]').forEach(function(layer) {
        layer.style.display = visible ? '' : 'none';
      });
      var first = marks.find(function(mark) { return mark.getClientRects().length > 0; });
      marks.forEach(function(mark) { mark.setAttribute('tabindex', mark === first ? '0' : '-1'); });
      clearSelection();
    });
  });
  wrap._guiChartSync = sync;
  wrap._guiChartHideTooltip = hideTooltip;
  sync();
  return wrap;
}

function _guiChartData(props) {
  var d = props.data || props.points || props.values || props.series || props.items;
  if (!Array.isArray(d)) return [];
  return d.map(function(item, i) {
    if (typeof item === 'number') return { label: String(i + 1), value: item };
    if (item && typeof item === 'object') {
      var v = item.value != null ? item.value : (item.y != null ? item.y : item.count);
      return { label: item.label != null ? String(item.label) : (item.name != null ? String(item.name) : String(i + 1)),
               value: Number(v) || 0, color: item.color };
    }
    return { label: String(i + 1), value: Number(item) || 0 };
  });
}

function _guiFmtNum(n) {
  n = Number(n);
  if (!isFinite(n)) return '';
  var a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n * 100) / 100);
}

function _guiChartShell(props, extraClass) {
  var wrap = document.createElement('div');
  wrap.className = 'gui-chart ' + extraClass;
  wrap._guiChartPoints = [];
  if (props.title) {
    var t = document.createElement('div');
    t.className = 'gui-chart-title';
    t.textContent = props.title;
    wrap.appendChild(t);
  }
  return wrap;
}

function _guiChartEmpty(wrap) {
  var e = document.createElement('div');
  e.className = 'gui-chart-empty';
  e.textContent = 'No data';
  wrap.appendChild(e);
  return wrap;
}

function _guiBarChart(props) {
  var wrap = _guiChartShell(props, 'gui-barchart');
  var data = _guiChartData(props);
  if (!data.length) return _guiChartEmpty(wrap);
  var max = props.max != null ? Number(props.max) : Math.max.apply(null, data.map(function(d) { return d.value; }).concat([0]));
  if (!(max > 0)) max = 1;
  var horizontal = !!props.horizontal;
  var plot = document.createElement('div');
  plot.className = 'gui-bars' + (horizontal ? ' horizontal' : '');
  data.forEach(function(d, i) {
    var color = _guiChartColor(d.color, i);
    var pct = Math.max(0, Math.min(100, (d.value / max) * 100));
    var item = document.createElement('div');
    item.className = 'gui-bar-item';
    item.setAttribute('data-gui-point', String(wrap._guiChartPoints.length));
    _guiChartMark(wrap, d, d.label + ': ' + d.value);
    item.innerHTML =
      '<div class="gui-bar-value">' + escHtml(_guiFmtNum(d.value)) + '</div>' +
      '<div class="gui-bar-track"><div class="gui-bar-fill" style="' +
        (horizontal ? 'width' : 'height') + ':' + pct.toFixed(1) + '%;background:' + color + '"></div></div>' +
      '<div class="gui-bar-label" title="' + escHtml(d.label) + '">' + escHtml(d.label) + '</div>';
    plot.appendChild(item);
  });
  wrap.appendChild(plot);
  return wrap;
}

function _guiLineChart(props, area) {
  var wrap = _guiChartShell(props, area ? 'gui-areachart' : 'gui-linechart');
  var data = _guiChartData(props);
  if (data.length < 2) return _guiChartEmpty(wrap);
  var vals = data.map(function(d) { return d.value; });
  var min = props.min != null ? Number(props.min) : Math.min.apply(null, vals);
  var max = props.max != null ? Number(props.max) : Math.max.apply(null, vals);
  if (min === max) max = min + 1;
  var W = 320, H = 140, pad = 16;
  var n = data.length;
  var X = function(i) { return pad + (W - pad * 2) * (i / (n - 1)); };
  var Y = function(v) { return pad + (H - pad * 2) * (1 - (v - min) / (max - min)); };
  var pts = data.map(function(d, i) { return X(i).toFixed(1) + ',' + Y(d.value).toFixed(1); }).join(' ');
  var color = _guiChartColor(props.color);
  var svg = '<svg class="gui-chart-svg" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="group" aria-label="Trend chart">';
  if (area) {
    svg += '<polygon fill="' + color + '" opacity="0.15" points="' +
      pad + ',' + (H - pad) + ' ' + pts + ' ' + (W - pad) + ',' + (H - pad) + '"/>';
  }
  svg += '<polyline fill="none" stroke="' + color + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="' + pts + '"/>';
  data.forEach(function(d, i) {
    svg += '<g' + _guiChartMark(wrap, d, d.label + ': ' + d.value) + '><circle cx="' + X(i).toFixed(1) +
      '" cy="' + Y(d.value).toFixed(1) + '" r="3" fill="' + color + '"/><circle cx="' + X(i).toFixed(1) +
      '" cy="' + Y(d.value).toFixed(1) + '" r="12" fill="transparent"/></g>';
  });
  svg += '</svg>';
  var body = document.createElement('div');
  body.className = 'gui-chart-body';
  body.innerHTML = svg;
  wrap.appendChild(body);
  var labels = document.createElement('div');
  labels.className = 'gui-chart-xlabels';
  labels.innerHTML = '<span>' + escHtml(data[0].label) + '</span><span>' + escHtml(data[n - 1].label) + '</span>';
  wrap.appendChild(labels);
  return wrap;
}

function _guiArcPath(cx, cy, r, inner, a0, a1, color, attributes) {
  var large = (a1 - a0) > Math.PI ? 1 : 0;
  var x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
  var x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
  if (inner > 0) {
    var xi0 = cx + inner * Math.cos(a0), yi0 = cy + inner * Math.sin(a0);
    var xi1 = cx + inner * Math.cos(a1), yi1 = cy + inner * Math.sin(a1);
    return '<path' + (attributes || '') + ' d="M' + x0.toFixed(2) + ' ' + y0.toFixed(2) + ' A' + r + ' ' + r + ' 0 ' + large + ' 1 ' +
      x1.toFixed(2) + ' ' + y1.toFixed(2) + ' L' + xi1.toFixed(2) + ' ' + yi1.toFixed(2) + ' A' + inner + ' ' + inner +
      ' 0 ' + large + ' 0 ' + xi0.toFixed(2) + ' ' + yi0.toFixed(2) + ' Z" fill="' + color + '"/>';
  }
  return '<path' + (attributes || '') + ' d="M' + cx + ' ' + cy + ' L' + x0.toFixed(2) + ' ' + y0.toFixed(2) + ' A' + r + ' ' + r + ' 0 ' +
    large + ' 1 ' + x1.toFixed(2) + ' ' + y1.toFixed(2) + ' Z" fill="' + color + '"/>';
}

function _guiPieChart(props, donut) {
  var wrap = _guiChartShell(props, donut ? 'gui-donutchart' : 'gui-piechart');
  var data = _guiChartData(props).filter(function(d) { return d.value > 0; });
  if (!data.length) return _guiChartEmpty(wrap);
  var total = data.reduce(function(a, d) { return a + d.value; }, 0) || 1;
  var cx = 70, cy = 70, r = 62, inner = donut ? 36 : 0;
  var ang = -Math.PI / 2;
  var svg = '<svg class="gui-pie-svg" viewBox="0 0 140 140" role="group" aria-label="Composition chart">';
  if (data.length === 1) {
    var c0 = _guiChartColor(data[0].color);
    svg += '<circle' + _guiChartMark(wrap, data[0], data[0].label + ': ' + data[0].value + ' (100%)') +
      ' cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="' + c0 + '"/>';
    if (inner > 0) svg += '<circle cx="' + cx + '" cy="' + cy + '" r="' + inner + '" fill="var(--fau-surface, #1a1a1a)" pointer-events="none"/>';
  } else {
    data.forEach(function(d, i) {
      var frac = d.value / total;
      var a2 = ang + frac * 2 * Math.PI;
      var color = _guiChartColor(d.color, i);
      svg += _guiArcPath(cx, cy, r, inner, ang, a2, color,
        _guiChartMark(wrap, d, d.label + ': ' + d.value + ' (' + Math.round(frac * 100) + '%)'));
      ang = a2;
    });
  }
  svg += '</svg>';
  var body = document.createElement('div');
  body.className = 'gui-pie-body';
  var legend = data.map(function(d, i) {
    var color = _guiChartColor(d.color, i);
    var pct = Math.round((d.value / total) * 100);
    return '<div class="gui-pie-legend-row" data-gui-point="' + i + '"><span class="gui-pie-dot" style="background:' + color + '"></span>' +
      '<span class="gui-pie-legend-label">' + escHtml(d.label) + '</span>' +
      '<span class="gui-pie-legend-val">' + pct + '%</span></div>';
  }).join('');
  body.innerHTML = svg + '<div class="gui-pie-legend">' + legend + '</div>';
  wrap.appendChild(body);
  return wrap;
}

function _guiRadialChart(props) {
  var wrap = _guiChartShell(props, 'gui-radialchart');
  var value = Number(props.value != null ? props.value : 0);
  var max = props.max != null ? Number(props.max) : 100;
  var pct = max ? Math.max(0, Math.min(1, value / max)) : 0;
  var color = _guiChartColor(props.color);
  var cx = 70, cy = 70, r = 54;
  var circ = 2 * Math.PI * r;
  var dash = (pct * circ).toFixed(1) + ' ' + circ.toFixed(1);
  var center = props.centerLabel != null ? String(props.centerLabel)
    : (props.max != null ? _guiFmtNum(value) : Math.round(pct * 100) + '%');
  var svg = '<svg class="gui-radial-svg" viewBox="0 0 140 140" role="group" aria-label="Score chart"><g' +
    _guiChartMark(wrap, { label: props.label || 'Value', value: value, max: max },
      (props.label || 'Value') + ': ' + value + ' / ' + max) + '>' +
    '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="var(--fau-border, #333)" stroke-width="12"/>' +
    '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="12" ' +
      'stroke-linecap="round" stroke-dasharray="' + dash + '" transform="rotate(-90 ' + cx + ' ' + cy + ')"/>' +
    '<text x="70" y="74" text-anchor="middle" class="gui-radial-text">' + escHtml(center) + '</text>' +
    '</g></svg>';
  var body = document.createElement('div');
  body.className = 'gui-radial-body';
  body.innerHTML = svg + (props.label ? '<div class="gui-radial-label">' + escHtml(props.label) + '</div>' : '');
  wrap.appendChild(body);
  return wrap;
}

function _guiChartNumber(value) {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''))
    && isFinite(Number(value));
}

function _guiChartColor(color, index) {
  var value = String(color || '');
  return /^(#[0-9a-f]{3,8}|[a-z]+|var\(--[a-z0-9-]+\)|(?:rgb|hsl)a?\([\d.,%+\s-]+\))$/i.test(value)
    ? value : _GUI_CHART_PALETTE[(index || 0) % _GUI_CHART_PALETTE.length];
}

function _guiChartInvalid(wrap, message) {
  var error = document.createElement('div');
  error.className = 'gui-chart-empty';
  error.setAttribute('role', 'status');
  error.textContent = 'Invalid chart data: ' + message;
  wrap.appendChild(error);
  return wrap;
}

function _guiChartFinish(wrap, props, width, height, markup, columns, rows) {
  var plot = document.createElement('div');
  plot.className = 'gui-chart-plot';
  plot.innerHTML = '<svg class="gui-data-svg" viewBox="0 0 ' + width + ' ' + height +
    '" role="group" aria-label="' + escHtml(String(props.title || 'Data visualization')) + '">' +
    '<title>' + escHtml(String(props.title || 'Data visualization')) + '</title>' + markup + '</svg>';
  wrap.appendChild(plot);
  var details = document.createElement('details');
  details.className = 'gui-chart-data';
  var summary = document.createElement('summary');
  summary.textContent = 'View chart data';
  details.appendChild(summary);
  var table = document.createElement('table');
  var caption = document.createElement('caption');
  caption.textContent = props.title || 'Chart data';
  table.appendChild(caption);
  var head = document.createElement('thead');
  var heading = document.createElement('tr');
  columns.forEach(function(label) {
    var cell = document.createElement('th');
    cell.setAttribute('scope', 'col');
    cell.textContent = label;
    heading.appendChild(cell);
  });
  head.appendChild(heading);
  table.appendChild(head);
  var body = document.createElement('tbody');
  rows.forEach(function(row) {
    var tr = document.createElement('tr');
    row.forEach(function(value) {
      var cell = document.createElement('td');
      cell.textContent = String(value);
      tr.appendChild(cell);
    });
    body.appendChild(tr);
  });
  table.appendChild(body);
  details.appendChild(table);
  wrap.appendChild(details);
  return wrap;
}

function _guiRadarChart(props) {
  var wrap = _guiChartShell(props, 'gui-radarchart');
  var data = props.data || props.points || props.values;
  var labels = props.axes || props.labels;
  var series = props.series;
  if (!Array.isArray(series) || !series.length || !series[0] || !Array.isArray(series[0].values)) {
    if (!Array.isArray(data) || !data.length) return _guiChartEmpty(wrap);
    labels = data.map(function(d, i) {
      return String(d && typeof d === 'object' ? (d.label ?? d.name ?? d.axis ?? (i + 1)) : (labels && labels[i]) ?? (i + 1));
    });
    series = [{ label: props.label || 'Value', color: props.color, values: data.map(function(d) {
      return d && typeof d === 'object' ? (d.value ?? d.y) : d;
    }) }];
  }
  if (!Array.isArray(labels) || labels.length < 3) return _guiChartInvalid(wrap, 'radar charts need at least three axes.');
  labels = labels.map(String);
  if (series.some(function(s) {
    return !s || !Array.isArray(s.values) || s.values.length !== labels.length || !s.values.every(_guiChartNumber);
  })) return _guiChartInvalid(wrap, 'each radar series needs one finite value per axis.');
  var values = series.reduce(function(all, s) { return all.concat(s.values.map(Number)); }, []);
  var min = props.min == null ? Math.min(0, Math.min.apply(null, values)) : Number(props.min);
  var max = props.max == null ? Math.max.apply(null, values.concat([min + 1])) : Number(props.max);
  if (!isFinite(min) || !isFinite(max) || !isFinite(max - min) || max <= min) return _guiChartInvalid(wrap, 'max must be greater than min with a finite range.');
  var cx = 240, cy = 175, radius = 110;
  var point = function(i, r) {
    var a = i * 2 * Math.PI / labels.length - Math.PI / 2;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };
  var points = function(r) {
    return labels.map(function(_, i) { return point(i, r).join(','); }).join(' ');
  };
  var svg = '';
  for (var ring = 1; ring <= 4; ring++) {
    svg += '<polygon class="gui-chart-grid" points="' + points(radius * ring / 4) + '"/>';
  }
  labels.forEach(function(label, i) {
    var end = point(i, radius), text = point(i, radius + 22);
    var anchor = Math.abs(text[0] - cx) < 1 ? 'middle' : text[0] > cx ? 'start' : 'end';
    svg += '<line class="gui-chart-grid" x1="' + cx + '" y1="' + cy + '" x2="' + end[0] + '" y2="' + end[1] + '"/>' +
      '<text class="gui-chart-label" x="' + text[0] + '" y="' + (text[1] + 4) + '" text-anchor="' + anchor + '">' +
      '<title>' + escHtml(label) + '</title>' + escHtml(label.length > 18 ? label.slice(0, 17) + '...' : label) + '</text>';
  });
  var rows = [];
  series.forEach(function(s, index) {
    var color = _guiChartColor(s.color, index);
    var name = String(s.label || s.name || 'Series ' + (index + 1));
    var polygon = s.values.map(function(value, i) {
      return point(i, radius * Math.max(0, Math.min(1, (Number(value) - min) / (max - min)))).join(',');
    }).join(' ');
    svg += '<g data-gui-series="' + index + '"><polygon class="gui-radar-series" points="' + polygon + '" fill="' + color + '" fill-opacity=".15" stroke="' +
      color + '" stroke-width="2"><title>' + escHtml(name) + '</title></polygon>';
    s.values.forEach(function(value, i) {
      var pos = point(i, radius * Math.max(0, Math.min(1, (Number(value) - min) / (max - min))));
      svg += '<g' + _guiChartMark(wrap, { label: labels[i], series: name, seriesIndex: index, value: Number(value) },
        name + ' / ' + labels[i] + ': ' + value) + '><circle cx="' + pos[0] + '" cy="' + pos[1] +
        '" r="3.5" fill="' + color + '"/><circle cx="' + pos[0] + '" cy="' + pos[1] + '" r="12" fill="transparent"/></g>';
      rows.push([name, labels[i], Number(value)]);
    });
    svg += '</g>';
  });
  svg += '<text class="gui-chart-label" x="12" y="20">Scale: ' + _guiFmtNum(min) + ' - ' + _guiFmtNum(max) + '</text>';
  _guiChartFinish(wrap, props, 480, 350, svg, ['Series', 'Axis', 'Value'], rows);
  if (series.length > 1) {
    var legend = document.createElement('div');
    legend.className = 'gui-chart-legend';
    series.forEach(function(s, index) {
      var item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('data-gui-series-toggle', String(index));
      item.setAttribute('aria-pressed', 'true');
      item.setAttribute('aria-label', 'Show ' + (s.label || s.name || 'Series ' + (index + 1)));
      var dot = document.createElement('span');
      dot.className = 'gui-pie-dot';
      dot.style.backgroundColor = _guiChartColor(s.color, index);
      item.appendChild(dot);
      item.appendChild(document.createTextNode(String(s.label || s.name || 'Series ' + (index + 1))));
      legend.appendChild(item);
    });
    wrap.appendChild(legend);
  }
  return wrap;
}

function _guiHeatmap(props) {
  var wrap = _guiChartShell(props, 'gui-heatmap');
  var data = props.data;
  if (!Array.isArray(data) || !data.length) return _guiChartEmpty(wrap);
  if (data.some(function(d) { return !d || d.x == null || d.y == null || !_guiChartNumber(d.value); })) {
    return _guiChartInvalid(wrap, 'heatmap cells need x, y, and a finite value.');
  }
  var xs = Array.isArray(props.xLabels) ? props.xLabels.map(String) : Array.from(new Set(data.map(function(d) { return String(d.x); })));
  var ys = Array.isArray(props.yLabels) ? props.yLabels.map(String) : Array.from(new Set(data.map(function(d) { return String(d.y); })));
  if (!xs.length || !ys.length || new Set(xs).size !== xs.length || new Set(ys).size !== ys.length) {
    return _guiChartInvalid(wrap, 'heatmap axis labels must be nonempty and unique.');
  }
  var seen = new Set(), cells = [];
  for (var i = 0; i < data.length; i++) {
    var d = data[i], x = xs.indexOf(String(d.x)), y = ys.indexOf(String(d.y));
    if (x < 0 || y < 0 || seen.has(x + ':' + y)) return _guiChartInvalid(wrap, 'heatmap coordinates must match the axes and be unique.');
    seen.add(x + ':' + y);
    cells.push({ x: x, y: y, value: Number(d.value) });
  }
  var vals = cells.map(function(d) { return d.value; });
  var min = props.min == null ? Math.min.apply(null, vals) : Number(props.min);
  var max = props.max == null ? Math.max.apply(null, vals) : Number(props.max);
  if (!isFinite(min) || !isFinite(max) || !isFinite(max - min) || max < min) return _guiChartInvalid(wrap, 'max must be at least min with a finite range.');
  var size = 40, left = 110, top = 36;
  var width = Math.max(320, left + xs.length * size + 12), height = top + ys.length * size + 32;
  var color = _guiChartColor(props.color);
  var svg = '', rows = [];
  xs.forEach(function(label, x) {
    svg += '<text class="gui-chart-label" x="' + (left + (x + .5) * size) + '" y="22" text-anchor="middle"><title>' +
      escHtml(label) + '</title>' + escHtml(label.length > 6 ? label.slice(0, 5) + '...' : label) + '</text>';
  });
  ys.forEach(function(label, y) {
    svg += '<text class="gui-chart-label" x="' + (left - 8) + '" y="' + (top + (y + .5) * size + 4) +
      '" text-anchor="end"><title>' + escHtml(label) + '</title>' + escHtml(label.length > 16 ? label.slice(0, 15) + '...' : label) + '</text>';
  });
  cells.forEach(function(d) {
    var intensity = max === min ? 1 : Math.max(0, Math.min(1, (d.value - min) / (max - min)));
    svg += '<rect class="gui-heatmap-cell"' +
      _guiChartMark(wrap, { label: xs[d.x] + ' / ' + ys[d.y], x: xs[d.x], y: ys[d.y], value: d.value },
        xs[d.x] + ' / ' + ys[d.y] + ': ' + d.value) + ' x="' + (left + d.x * size) + '" y="' + (top + d.y * size) +
      '" width="38" height="38" rx="3" fill="' + color + '" fill-opacity="' + (.12 + .88 * intensity) + '">' +
      '<title>' + escHtml(xs[d.x] + ' / ' + ys[d.y] + ': ' + d.value) + '</title></rect>';
    rows.push([xs[d.x], ys[d.y], d.value]);
  });
  svg += '<text class="gui-chart-label" x="' + left + '" y="' + (height - 8) + '">' +
    _guiFmtNum(min) + ' (faint) - ' + _guiFmtNum(max) + ' (strong)</text>';
  return _guiChartFinish(wrap, props, width, height, svg, ['X', 'Y', 'Value'], rows);
}

function _guiSankey(props) {
  var wrap = _guiChartShell(props, 'gui-sankey');
  var rawNodes = props.nodes || (props.data && props.data.nodes);
  var rawLinks = props.links || (props.data && props.data.links);
  if (!Array.isArray(rawNodes) || !Array.isArray(rawLinks) || !rawNodes.length || !rawLinks.length) return _guiChartEmpty(wrap);
  var nodes = [], byId = new Map(), links = [];
  for (var i = 0; i < rawNodes.length; i++) {
    var raw = rawNodes[i];
    if (raw == null) return _guiChartInvalid(wrap, 'Sankey nodes need unique ids.');
    var id = String(typeof raw === 'object' ? (raw.id ?? raw.name ?? i) : raw);
    if (byId.has(id)) return _guiChartInvalid(wrap, 'Sankey nodes need unique ids.');
    var node = { id: id, label: String(typeof raw === 'object' ? (raw.label ?? raw.name ?? id) : raw),
      color: _guiChartColor(raw.color, i), incoming: 0, outgoing: 0, indegree: 0, depth: 0, edges: [] };
    nodes.push(node);
    byId.set(id, node);
  }
  var resolve = function(ref) { return typeof ref === 'number' ? nodes[ref] : byId.get(String(ref)); };
  for (var j = 0; j < rawLinks.length; j++) {
    var link = rawLinks[j];
    if (!link || !_guiChartNumber(link.value) || Number(link.value) < 0) return _guiChartInvalid(wrap, 'Sankey link values must be finite and nonnegative.');
    var source = resolve(link.source), target = resolve(link.target), value = Number(link.value);
    if (!source || !target) return _guiChartInvalid(wrap, 'Sankey links must reference existing nodes.');
    if (!value) continue;
    var edge = { source: source, target: target, value: value };
    links.push(edge);
    source.edges.push(edge);
    source.outgoing += value;
    target.incoming += value;
    target.indegree++;
  }
  if (!links.length) return _guiChartEmpty(wrap);
  var queue = nodes.filter(function(n) { return !n.indegree; }), visited = 0;
  for (var q = 0; q < queue.length; q++) {
    var current = queue[q];
    visited++;
    current.edges.forEach(function(e) {
      e.target.depth = Math.max(e.target.depth, current.depth + 1);
      if (--e.target.indegree === 0) queue.push(e.target);
    });
  }
  if (visited !== nodes.length) return _guiChartInvalid(wrap, 'Sankey flows must be acyclic; remove circular links.');
  nodes = nodes.filter(function(n) { return n.incoming || n.outgoing; });
  var depth = Math.max.apply(null, nodes.map(function(n) { return n.depth; }));
  var columns = Array.from({ length: depth + 1 }, function() { return []; });
  nodes.forEach(function(n) {
    if (!n.edges.length) n.depth = depth;
    n.value = Math.max(n.incoming, n.outgoing);
    columns[n.depth].push(n);
  });
  var most = Math.max.apply(null, columns.map(function(c) { return c.length; }));
  var width = Math.max(560, (depth + 1) * 150), height = Math.max(280, most * 36 + 32);
  var pad = 16, gap = 18, bar = 14;
  var scale = Math.min.apply(null, columns.filter(function(c) { return c.length; }).map(function(c) {
    return (height - pad * 2 - gap * (c.length - 1)) / c.reduce(function(sum, n) { return sum + n.value; }, 0);
  }));
  if (!isFinite(scale) || scale <= 0) return _guiChartInvalid(wrap, 'Sankey flow totals are too large.');
  columns.forEach(function(col, index) {
    var total = col.reduce(function(sum, n) { return sum + n.value * scale; }, 0) + gap * Math.max(0, col.length - 1);
    var y = (height - total) / 2;
    col.forEach(function(n) {
      n.x = pad + index * (width - 2 * pad - bar) / depth;
      n.y = y; n.height = n.value * scale; n.inOffset = 0; n.outOffset = 0;
      y += n.height + gap;
    });
  });
  var svg = '', rows = [];
  links.forEach(function(e) {
    var thickness = e.value * scale;
    var x1 = e.source.x + bar, x2 = e.target.x, mid = (x1 + x2) / 2;
    var y1 = e.source.y + e.source.outOffset + thickness / 2;
    var y2 = e.target.y + e.target.inOffset + thickness / 2;
    e.source.outOffset += thickness; e.target.inOffset += thickness;
    svg += '<path class="gui-sankey-link"' + _guiChartMark(wrap,
      { kind: 'link', label: e.source.label + ' -> ' + e.target.label, source: e.source.id, target: e.target.id, value: e.value },
      e.source.label + ' -> ' + e.target.label + ': ' + e.value) + ' d="M' + x1 + ',' + y1 + ' C' + mid + ',' + y1 + ' ' + mid + ',' + y2 +
      ' ' + x2 + ',' + y2 + '" fill="none" stroke="' + e.source.color + '" stroke-opacity=".35" stroke-width="' + thickness + '">' +
      '<title>' + escHtml(e.source.label + ' -> ' + e.target.label + ': ' + e.value) + '</title></path>';
    rows.push([e.source.label, e.target.label, e.value]);
  });
  nodes.forEach(function(n) {
    var last = n.depth === depth;
    svg += '<rect class="gui-sankey-node"' + _guiChartMark(wrap, { kind: 'node', id: n.id, label: n.label, value: n.value },
      n.label + ': ' + n.value) + ' x="' + n.x + '" y="' + n.y + '" width="' + bar + '" height="' + n.height +
      '" fill="' + n.color + '"><title>' + escHtml(n.label + ': ' + n.value) + '</title></rect>' +
      '<text class="gui-chart-label" x="' + (last ? n.x - 6 : n.x + bar + 6) + '" y="' + (n.y + n.height / 2 + 4) +
      '" text-anchor="' + (last ? 'end' : 'start') + '"><title>' + escHtml(n.label) + '</title>' +
      escHtml(n.label.length > 16 ? n.label.slice(0, 15) + '...' : n.label) + '</text>';
  });
  return _guiChartFinish(wrap, props, width, height, svg, ['Source', 'Target', 'Value'], rows);
}

function _guiScatterChart(props, bubble) {
  var wrap = _guiChartShell(props, bubble ? 'gui-bubblechart' : 'gui-scatterchart');
  var data = props.data || props.points;
  if (!Array.isArray(data) || !data.length) return _guiChartEmpty(wrap);
  if (data.some(function(d) {
    return !d || !_guiChartNumber(d.x) || !_guiChartNumber(d.y) || (bubble && (!_guiChartNumber(d.value) || Number(d.value) < 0));
  })) return _guiChartInvalid(wrap, 'points need finite x/y coordinates; bubbles also need a nonnegative value.');
  var xs = data.map(function(d) { return Number(d.x); }), ys = data.map(function(d) { return Number(d.y); });
  var minX = props.minX == null ? Math.min.apply(null, xs) : Number(props.minX);
  var maxX = props.maxX == null ? Math.max.apply(null, xs) : Number(props.maxX);
  var minY = props.minY == null ? Math.min.apply(null, ys) : Number(props.minY);
  var maxY = props.maxY == null ? Math.max.apply(null, ys) : Number(props.maxY);
  if (![minX, maxX, minY, maxY].every(isFinite) || maxX < minX || maxY < minY) return _guiChartInvalid(wrap, 'axis bounds must be finite and ordered.');
  if (maxX === minX) { var dx = Math.max(1, Math.abs(minX) * .05); minX -= dx; maxX += dx; }
  if (maxY === minY) { var dy = Math.max(1, Math.abs(minY) * .05); minY -= dy; maxY += dy; }
  if (!isFinite(maxX - minX) || !isFinite(maxY - minY)) return _guiChartInvalid(wrap, 'axis ranges must be finite.');
  var W = 480, H = 300, left = 58, right = 28, top = 28, bottom = 52;
  var X = function(x) { return left + (W - left - right) * (x - minX) / (maxX - minX); };
  var Y = function(y) { return H - bottom - (H - top - bottom) * (y - minY) / (maxY - minY); };
  var svg = '', rows = [];
  for (var tick = 0; tick <= 4; tick++) {
    var x = minX + (maxX - minX) * tick / 4, y = minY + (maxY - minY) * tick / 4;
    svg += '<line class="gui-chart-grid" x1="' + left + '" y1="' + Y(y) + '" x2="' + (W - right) + '" y2="' + Y(y) + '"/>' +
      '<text class="gui-chart-label" x="' + X(x) + '" y="' + (H - bottom + 20) + '" text-anchor="middle">' + _guiFmtNum(x) + '</text>' +
      '<text class="gui-chart-label" x="' + (left - 8) + '" y="' + (Y(y) + 4) + '" text-anchor="end">' + _guiFmtNum(y) + '</text>';
  }
  var largest = bubble ? Math.max.apply(null, data.map(function(d) { return Number(d.value); }).concat([1])) : 1;
  data.forEach(function(d, i) {
    var label = String(d.label ?? d.name ?? (i + 1));
    var radius = bubble ? Math.max(3, 18 * Math.sqrt(Number(d.value) / largest)) : 4;
    if (Number(d.x) >= minX && Number(d.x) <= maxX && Number(d.y) >= minY && Number(d.y) <= maxY) {
      svg += '<g' + _guiChartMark(wrap,
        Object.assign({ label: label, x: Number(d.x), y: Number(d.y) }, bubble ? { value: Number(d.value) } : {}),
        label + ': (' + d.x + ', ' + d.y + ')' + (bubble ? ', value: ' + d.value : '')) +
        '><circle class="gui-scatter-point" cx="' + X(Number(d.x)) + '" cy="' + Y(Number(d.y)) + '" r="' + radius +
        '" fill="' + _guiChartColor(d.color || props.color) + '" fill-opacity=".7"><title>' +
        escHtml(label + ': (' + d.x + ', ' + d.y + ')' + (bubble ? ', value: ' + d.value : '')) + '</title></circle>' +
        '<circle cx="' + X(Number(d.x)) + '" cy="' + Y(Number(d.y)) + '" r="' + Math.max(12, radius) + '" fill="transparent"/></g>';
    }
    rows.push(bubble ? [label, Number(d.x), Number(d.y), Number(d.value)] : [label, Number(d.x), Number(d.y)]);
  });
  if (props.xLabel) svg += '<text class="gui-chart-label" x="240" y="294" text-anchor="middle">' + escHtml(String(props.xLabel)) + '</text>';
  if (props.yLabel) svg += '<text class="gui-chart-label" transform="translate(12 140) rotate(-90)" text-anchor="middle">' + escHtml(String(props.yLabel)) + '</text>';
  return _guiChartFinish(wrap, props, W, H, svg, bubble ? ['Label', 'X', 'Y', 'Value'] : ['Label', 'X', 'Y'], rows);
}

// ── Tree renderer ─────────────────────────────────────────────────────────

function _genUiRenderElement(id, elements, store, depth) {
  if (depth > 20) return document.createTextNode(''); // guard against cycles
  var el = elements[id];
  if (!el) return document.createTextNode('');

  // Visibility
  if (!_genUiVisible(el, store)) {
    var placeholder = document.createElement('span');
    placeholder.style.display = 'none';
    placeholder.dataset.guiId = id;
    // Re-render on state changes
    store.subscribe(function() {
      var vis = _genUiVisible(el, store);
      if (vis && placeholder.parentNode) {
        var rendered = _genUiRenderElement(id, elements, store, depth);
        placeholder.parentNode.replaceChild(rendered, placeholder);
      }
    });
    return placeholder;
  }

  var props = _genUiProps(el.props, store);
  var children = (el.children || []).map(function(cid) {
    return _genUiRenderElement(cid, elements, store, depth + 1);
  });

  var renderer = _genUiComponents[el.type];
  if (!renderer) {
    // Unknown component — render as a dimmed label
    var unknown = document.createElement('div');
    unknown.className = 'gui-unknown';
    unknown.textContent = '[' + (el.type || '?') + ']';
    return unknown;
  }
  var rendered = renderer(el, props, children, store);
  // Universal grid-cell sizing: props.span / props.rowSpan apply
  // grid-column / grid-row span on the rendered node. No-op when the
  // parent isn't a CSS grid, so it's safe to set unconditionally.
  if (rendered && rendered.style) {
    var sp = parseInt(props.span, 10);
    if (isFinite(sp) && sp > 1) rendered.style.gridColumn = 'span ' + sp;
    var rsp = parseInt(props.rowSpan, 10);
    if (isFinite(rsp) && rsp > 1) rendered.style.gridRow = 'span ' + rsp;
  }

  // Generic display reactivity: the tree renders once, so a display element
  // whose props are bound to state (e.g. a Stat/Text/Progress/chart reading
  // {$state}/{$template}/{$cond}) would freeze at its initial value. For the
  // whitelisted display types, re-resolve and repaint whenever state changes.
  // Inputs manage their own two-way ($bindState) binding and are excluded.
  if (rendered && _GENUI_REACTIVE_TYPES[el.type] &&
      (_genUiHasDynamic(el.props) || (rendered._guiChartPoints && props.selectionStatePath))) {
    var holder = rendered;
    // Alert and List append spec children after their own display content.
    // Keep that subtree mounted so typing preserves focus, IME and undo history.
    var preserveChildren = children.length && (el.type === 'Alert' || el.type === 'List');
    var chartKey = rendered._guiChartPoints ? _guiChartRenderKey(props) : null;
    store.subscribe(function() {
      if (!holder || !holder.parentNode) return;
      var p2 = _genUiProps(el.props, store);
      // Action templates resolve on activation; unrelated state changes must
      // not replace a chart and discard its keyboard focus or legend toggles.
      if (chartKey !== null && chartKey === _guiChartRenderKey(p2)) {
        if (holder._guiChartSync) holder._guiChartSync();
        return;
      }
      if (holder._guiChartHideTooltip) holder._guiChartHideTooltip();
      var fresh;
      try { fresh = renderer(el, p2, [], store); } catch (_) { return; }
      if (!fresh) return;
      if (fresh.style) {
        var s2 = parseInt(p2.span, 10);
        if (isFinite(s2) && s2 > 1) fresh.style.gridColumn = 'span ' + s2;
        var r2 = parseInt(p2.rowSpan, 10);
        if (isFinite(r2) && r2 > 1) fresh.style.gridRow = 'span ' + r2;
      }
      if (preserveChildren) {
        var nested = Array.from(holder.childNodes).slice(-children.length);
        if (holder.tagName === fresh.tagName) {
          while (holder.childNodes.length > children.length) holder.firstChild.remove();
          holder.className = fresh.className;
          holder.style.cssText = fresh.style.cssText;
          while (fresh.firstChild) holder.insertBefore(fresh.firstChild, nested[0]);
          return;
        }
        holder.parentNode.insertBefore(fresh, holder);
        nested.forEach(function(child) {
          if (fresh.moveBefore && fresh.isConnected) fresh.moveBefore(child, null);
          else fresh.appendChild(child);
        });
        holder.remove();
      } else {
        holder.parentNode.replaceChild(fresh, holder);
      }
      holder = fresh;
      if (chartKey !== null) chartKey = _guiChartRenderKey(p2);
    });
  }
  return rendered;
}

// Display components that are safe to re-render in place on state change
// (no focusable form inputs inside that would lose focus/caret).
var _GENUI_REACTIVE_TYPES = {
  Text: 1, Heading: 1, Badge: 1, Stat: 1, Progress: 1, KeyValue: 1, Alert: 1,
  Code: 1, Icon: 1, Table: 1, List: 1, Image: 1, Divider: 1, Rating: 1,
  BarChart: 1, LineChart: 1, AreaChart: 1, PieChart: 1, DonutChart: 1,
  RadialChart: 1, Gauge: 1,
  RadarChart: 1, SpiderChart: 1, Heatmap: 1, HeatMap: 1,
  Sankey: 1, SankeyChart: 1, ScatterChart: 1, BubbleChart: 1,
};

// Deep-scan raw props for a dynamic expression sentinel. $bindState is excluded
// because it denotes a two-way input binding, not a display-only dependency.
function _genUiHasDynamic(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.$bindState !== undefined) return false;
  if (obj.$state !== undefined || obj.$template !== undefined || obj.$cond !== undefined) return true;
  for (var k in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, k) && _genUiHasDynamic(obj[k])) return true;
  }
  return false;
}

// ── Public API ────────────────────────────────────────────────────────────

// Renders a gen-ui spec into a container element
function renderGenUI(spec, container, restoredState) {
  var store = _genUiCreateState(restoredState || spec.state || {});
  container._genUiState = store;
  // Per-spec theme override: spec.theme = { accent?, font?, surface? }
  // Maps to CSS custom props on the container so child .gui-* classes can
  // pick them up via var(--gui-accent, fallback). Only safe values reach
  // CSS — colors are whitelisted to css color tokens, font names to a
  // conservative charset.
  var theme = spec.theme && typeof spec.theme === 'object' ? spec.theme : null;
  if (theme) {
    var safeColor = /^(#[0-9a-f]{3,8}|rgb\(|rgba\(|hsl\(|hsla\(|var\(--[a-z0-9-]+\)|[a-z]+)$/i;
    var safeFont = /^[a-z0-9 ,_'"-]{1,80}$/i;
    if (theme.accent  && safeColor.test(String(theme.accent)))  container.style.setProperty('--gui-accent',  String(theme.accent));
    if (theme.surface && safeColor.test(String(theme.surface))) container.style.setProperty('--gui-surface', String(theme.surface));
    if (theme.font    && safeFont.test(String(theme.font)))     container.style.setProperty('--gui-font',    String(theme.font));
  }
  try {
    var root = _genUiRenderElement(spec.root, spec.elements || {}, store, 0);
    container.appendChild(root);
  } catch (e) {
    container.innerHTML = '<div class="gui-error"><i class="ti ti-alert-circle"></i> Render error: ' + escHtml(e.message) + '</div>';
    return;
  }
  // Make uniform N×1fr Grids reflow based on available width. Authors
  // pick a column count assuming the chat bubble (~820px), but the same
  // spec can be opened in a wide browser tab, a narrow split pane, or a
  // collapsed sidebar. Rewriting only uniform 1fr tracks preserves any
  // intentional non-uniform layout (e.g. '240px 1fr' sidebars).
  _genUiReflowGrids(container);
}

function _genUiReflowGrids(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  var grids = root.querySelectorAll('.gui-grid');
  for (var i = 0; i < grids.length; i++) {
    var g = grids[i];
    var cur = g.style.gridTemplateColumns || '';
    var m = cur.match(/^repeat\((\d+)\s*,\s*1fr\)$/);
    if (!m) continue;
    var n = parseInt(m[1], 10);
    if (!(n >= 2)) continue;
    // min(100%, 260px) keeps cells from overflowing on phones while
    // still asking for ~260px before wrapping on desktop. auto-fit lets
    // the grid use *more* columns than the author asked for when the
    // container is wide enough (browser tab, big monitor) and *fewer*
    // when it's narrower (split pane, mobile).
    g.style.gridTemplateColumns =
      'repeat(auto-fit, minmax(min(100%, 260px), 1fr))';
    g.dataset.guiOriginalCols = String(n);
  }
}

// ── Derive a human-readable title from a spec ─────────────────────────────

function _genUiSpecTitle(spec) {
  // Try root element props.title, then first Heading text, then root type
  var root = spec.elements && spec.elements[spec.root];
  if (!root) return 'UI Component';
  if (root.props && root.props.title) return root.props.title;
  // Walk children for first Heading
  var all = Object.values(spec.elements);
  for (var i = 0; i < all.length; i++) {
    if (all[i].type === 'Heading' && all[i].props && all[i].props.text) return all[i].props.text;
  }
  return root.type || 'UI Component';
}

// ── Post-stream extractor ─────────────────────────────────────────────────
// Called after streaming completes (and on history load) to find all
// gen-ui placeholders and replace them with live rendered UI.

function extractAndRenderGenUI(buffer, msgEl, isHistoryLoad) {
  var blocks = msgEl.querySelectorAll('pre[data-special-lang="gen-ui"]');
  if (!blocks.length) return;
  if (_genUiShouldSuppressForShellMessage(msgEl)) {
    blocks.forEach(function(pre) {
      pre.remove();
    });
    return;
  }
  blocks.forEach(function(pre, blockIndex) {
    var code = pre.querySelector('code');
    var raw = code ? code.textContent : pre.textContent;
    var parsed = _parseGenUiSpecLoose(raw);
    var spec = parsed.spec;
    var specJson = parsed.specJson;
    if (!spec) {
      var errEl = document.createElement('div');
      errEl.className = 'gui-parse-error';
      var _m = (typeof state !== 'undefined' && state && state.model) ? String(state.model) : 'current model';
      errEl.innerHTML = '<i class="ti ti-alert-circle"></i> <strong>gen-ui:</strong> JSON parse error — ' + escHtml((parsed.error && parsed.error.message) || 'invalid JSON') + '<br><span style="opacity:.78">Model used: ' + escHtml(_m) + '. Try GPT-5.5 or Claude Sonnet, or ask for artifact:html fallback.</span>';
      pre.replaceWith(errEl);
      return;
    }
    if (!spec || !spec.root || !spec.elements) {
      // Tolerate a bare component shorthand: { type, props, children }
      if (spec && spec.type) {
        spec = { root: '__root__', elements: { '__root__': spec } };
      } else {
        var warnEl = document.createElement('div');
        warnEl.className = 'gui-parse-error';
        warnEl.textContent = 'gen-ui: spec must have root + elements (or a single type/props object)';
        pre.replaceWith(warnEl);
        return;
      }
    }

    var wrapper = document.createElement('div');
    wrapper.className = 'gui-root';
    var restored = msgEl._conversationViewState && msgEl._conversationViewState.genUI;
    renderGenUI(spec, wrapper, restored && restored[blockIndex]);

    // ── "Add to Project" footer ──────────────────────────────────────────
    var footer = document.createElement('div');
    footer.className = 'gui-footer';
    var title = _genUiSpecTitle(spec);

    // Stash the parsed spec + derived title on the wrapper so the
    // message-level "View in Browser" button can collect every gen-ui
    // block in this assistant message and share them together.
    wrapper._genUiSpec = spec;
    wrapper._genUiTitle = title;

    var saveBtn = document.createElement('button');
    saveBtn.className = 'gui-footer-btn';
    saveBtn.innerHTML = '<i class="ti ti-folder-plus"></i> Add to Project';
    saveBtn.addEventListener('click', function() {
      if (typeof saveGenUIToProject === 'function') {
        saveGenUIToProject(specJson, title);
      }
    });
    footer.appendChild(saveBtn);

    wrapper.appendChild(footer);

    pre.replaceWith(wrapper);
  });

  // Once all blocks are materialised, surface a single message-level
  // "View in Browser" button next to Copy / Regen. An assistant message
  // can render several gen-ui blocks (e.g. a hero card + a stat strip +
  // a table) and the user wants to mirror the *whole* set in one tab,
  // not one card at a time.
  _genUiEnsureMsgShareButton(msgEl);

  // ── Hoist schematic/SVG gen-ui blocks to the END of the message body ──
  // Models frequently emit the gen-ui block before the prose analysis even
  // when instructed otherwise, which buries the written summary below a
  // large diagram. When a gen-ui wrapper contains an SVG (typical for
  // circuit schematics rendered via fauna_render_circuit), move it to be
  // the last child of .msg-body so the prose analysis reads first.
  try {
    var body = msgEl.querySelector('.msg-body') || msgEl;
    var guis = body.querySelectorAll(':scope > .gui-root, :scope .gui-root');
    guis.forEach(function(wrap) {
      if (!wrap.querySelector('svg')) return;
      // Skip if it's already the last meaningful child of the body.
      var parent = wrap.parentNode;
      if (!parent) return;
      // Only hoist within the top-level message body, not nested containers.
      if (parent !== body) return;
      if (parent.lastElementChild === wrap) return;
      parent.appendChild(wrap);
    });
  } catch (_) { /* non-fatal */ }
}

function _genUiShouldSuppressForShellMessage(msgEl) {
  if (!msgEl) return false;
  return !!msgEl.querySelector('.shell-exec-block, code.language-shell-exec, code.language-shell_exec');
}

// ── Share to browser ─────────────────────────────────────────────────────
// Ensures the assistant message bubble has a single "View in Browser"
// action button alongside Copy / Regen. Called every time gen-ui blocks
// are (re-)materialised inside the message. Idempotent: if the button
// already exists it stays put; if all gen-ui wrappers are gone we yank
// the button so it doesn't lie about what's renderable.
function _genUiEnsureMsgShareButton(msgEl) {
  if (!msgEl || !msgEl.classList || !msgEl.classList.contains('ai')) return;
  var actions = msgEl.querySelector('.msg-actions');
  if (!actions) return;
  var wrappers = _genUiCollectMsgWrappers(msgEl);
  var existing = actions.querySelector('.msg-view-browser-btn');
  if (!wrappers.length) {
    if (existing) existing.remove();
    return;
  }
  if (existing) return;
  var btn = document.createElement('button');
  btn.className = 'msg-action-btn msg-view-browser-btn';
  btn.innerHTML = '<i class="ti ti-external-link"></i> View in Browser';
  btn.title = 'Open this message\u2019s UI in a browser tab · Shift-click to copy link';
  btn.addEventListener('click', function(evt) {
    _genUiShareMsgToBrowser(msgEl, btn, !!evt.shiftKey);
  });
  actions.appendChild(btn);
}

function _genUiCollectMsgWrappers(msgEl) {
  var body = msgEl.querySelector('.msg-body') || msgEl;
  var nodes = body.querySelectorAll('.gui-root');
  var out = [];
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i]._genUiSpec) out.push(nodes[i]);
  }
  return out;
}

// Gather every gen-ui spec inside this assistant message and POST them
// as a single share payload. The message element remembers the assigned
// share id, so each subsequent click updates the same URL — any open
// browser tab refreshes live over SSE. Shift-click copies the URL
// instead of opening it.
function _genUiShareMsgToBrowser(msgEl, btnEl, copyOnly) {
  var wrappers = _genUiCollectMsgWrappers(msgEl);
  if (!wrappers.length) {
    _genUiShareToast('No gen-ui to share in this message.', true);
    return;
  }
  var payload;
  var title;
  if (wrappers.length === 1) {
    payload = wrappers[0]._genUiSpec;
    title = wrappers[0]._genUiTitle || 'Shared UI';
  } else {
    // Multi-spec share — send the array as-is; the server validates each
    // entry and the standalone page renders them stacked.
    payload = wrappers.map(function(w) { return w._genUiSpec; });
    title = (wrappers[0]._genUiTitle || 'Shared UI') + ' + ' + (wrappers.length - 1) + ' more';
  }
  _genUiShareToBrowser(payload, title, msgEl, btnEl, copyOnly);
}

// POST the parsed spec to /api/genui/share and either open the returned
// URL in the user's default browser (Electron `shell.openExternal` when
// available, falling back to `window.open`) or copy the URL when the user
// shift-clicked. The target element (a .gui-root wrapper *or* a .msg
// bubble) remembers the assigned share id, so every click after the
// first reuses the same id — that way the open browser tab updates live
// over SSE instead of being orphaned.
function _genUiShareToBrowser(spec, title, targetEl, btnEl, copyOnly) {
  var existingId = targetEl && targetEl.dataset ? targetEl.dataset.shareId : '';
  var origLabel = btnEl ? btnEl.innerHTML : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerHTML = '<i class="ti ti-loader-2"></i> Sharing…';
  }
  var body = { spec: spec, title: title };
  if (existingId) body.id = existingId;
  fetch('/api/genui/share', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
    .then(function(r) {
      if (!r.ok) return r.json().then(function(j) { throw new Error(j.error || ('HTTP ' + r.status)); });
      return r.json();
    })
    .then(function(data) {
      if (targetEl && targetEl.dataset) targetEl.dataset.shareId = data.id;
      if (copyOnly) {
        return _genUiCopyText(data.url).then(function() {
          _genUiShareToast('Link copied: ' + data.url);
        });
      }
      // Prefer Electron shell.openExternal so the URL actually lands in
      // the user's default browser (not inside Fauna's BrowserWindow).
      try {
        if (window.electronAPI && typeof window.electronAPI.openExternal === 'function') {
          window.electronAPI.openExternal(data.url);
        } else if (window.fauna && typeof window.fauna.openExternal === 'function') {
          window.fauna.openExternal(data.url);
        } else {
          window.open(data.url, '_blank', 'noopener');
        }
      } catch (_) {
        window.open(data.url, '_blank', 'noopener');
      }
      _genUiShareToast('Opened in browser · ' + data.url);
    })
    .catch(function(e) {
      _genUiShareToast('Share failed: ' + e.message, true);
    })
    .then(function() {
      if (btnEl) {
        btnEl.disabled = false;
        // After the first share, swap the label to make the live-link
        // intent obvious. We keep the icon to avoid layout jitter.
        if (targetEl && targetEl.dataset && targetEl.dataset.shareId) {
          btnEl.innerHTML = '<i class="ti ti-refresh"></i> Update Browser View';
          btnEl.title = 'Push latest spec to the open browser tab · Shift-click to copy link';
        } else {
          btnEl.innerHTML = origLabel;
        }
      }
    });
}

function _genUiCopyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise(function(resolve, reject) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      var ok = document.execCommand('copy');
      ta.remove();
      ok ? resolve() : reject(new Error('execCommand copy failed'));
    } catch (e) { reject(e); }
  });
}

// Reuse the chat-app's toast if it exists; otherwise fall back to a tiny
// inline pill so this works on pages that don't load chat.js.
function _genUiShareToast(msg, isErr) {
  if (typeof _showToast === 'function') { _showToast(msg, !!isErr); return; }
  var t = document.createElement('div');
  t.textContent = msg;
  t.style.cssText = [
    'position:fixed', 'bottom:24px', 'left:50%', 'transform:translateX(-50%)',
    'background:' + (isErr ? '#5a1f1f' : '#202329'), 'color:#fff',
    'padding:10px 16px', 'border-radius:8px', 'font-size:12px',
    'box-shadow:0 8px 24px rgba(0,0,0,0.4)', 'z-index:99999',
    'max-width:80vw', 'overflow:hidden', 'text-overflow:ellipsis',
    'white-space:nowrap',
  ].join(';');
  document.body.appendChild(t);
  setTimeout(function() { t.style.transition = 'opacity .4s'; t.style.opacity = '0'; }, 2600);
  setTimeout(function() { t.remove(); }, 3100);
}

// ── Catalog prompt (for system prompt injection) ──────────────────────────
// Returns a markdown description of available components for the AI.

var GEN_UI_CATALOG_PROMPT = `
## Output format decision — artifact pane vs inline gen-ui vs plain text

Use this decision table every time you produce structured or visual output. Pick **exactly one** format.

### Use \`\`\`artifact:<type>:<title>\`\`\` (artifact pane) when:
- The output is a **file or document** the user will save, copy, or reuse (code, HTML, Markdown, JSON, CSV)
- The output is **long** (more than ~40 lines of content)
- The user's request contains words like *create*, *write*, *generate*, *build*, *draft* referencing a file or doc
- The output is runnable/executable (shell script, HTML page, full component)
- Artifact types: \`html\`, \`markdown\`, \`json\`, \`csv\`, \`code\`, \`text\`, \`files\`, \`summary\`

### Use a \`\`\`gen-ui\`\`\` block (inline in chat) when:
- The output is a **snapshot** of current data: metrics, status, comparison, leaderboard
- The output is a **compact interactive widget**: tabs, toggle, progress tracker, key-value list
- The user asked for a *dashboard*, *scorecard*, *summary card*, *checklist*, or *status overview*
- The content is **ephemeral** — not something the user needs to save or edit
- The output would be ≤ 30 logical elements and primarily visual/structured rather than prose

### Use **plain Markdown prose** when:
- The answer is conversational, explanatory, or a list of bullet points
- No special formatting would add clarity
- Never wrap plain explanations in gen-ui or artifact blocks

### Priority rule
Artifact > gen-ui > prose. If in doubt between artifact and gen-ui, ask: *would the user want to copy or save this later?* If yes → artifact. If it's just a visual aid for this moment → gen-ui.

---

## Generative UI (gen-ui inline blocks)
Render interactive UI components inline using a \`gen-ui\` code block containing a valid JSON flat spec.

**Spec shape:** \`{ "root": "id", "elements": { "id": { "type", "props", "children": [] } }, "state": {} }\`

### Available components
| Type | Key props | Notes |
|------|-----------|-------|
| \`BarChart\` | \`data\` ([{label,value,color?}] or [numbers]), \`title\`, \`max\`, \`horizontal\` | Compare categories. |
| \`LineChart\` / \`AreaChart\` | \`data\` ([{label,value}] or [numbers]), \`title\`, \`color\`, \`min\`, \`max\` | Ordered trends; at least two points. |
| \`PieChart\` / \`DonutChart\` | \`data\` ([{label,value,color?}]), \`title\` | Part-to-whole breakdown. |
| \`RadialChart\` / \`Gauge\` | \`value\`, \`max\`, \`label\`, \`color\`, \`centerLabel\` | Single score/progress ring, NOT a radar chart. |
| \`RadarChart\` / \`SpiderChart\` | \`data\` ([{label,value}]), \`title\`, \`min\`, \`max\`, \`color\`; OR \`axes\` ([strings]) + \`series\` ([{label,values:[numbers],color?}]) | Multi-axis/spider comparison with at least 3 axes and one value per series per axis. Set max for known scales. |
| \`Heatmap\` / \`HeatMap\` | \`data\` ([{x,y,value}]), \`xLabels\` / \`yLabels\` (optional ordered categories), \`title\`, \`min\`, \`max\`, \`color\` | x/y are category labels; unique cells. Faint=min, strong=max, missing=blank. |
| \`Sankey\` / \`SankeyChart\` | \`nodes\` ([strings or {id,label?,color?}]), \`links\` ([{source,target,value}]), \`title\` | Acyclic flow; references are string ids or numeric node indices, values nonnegative. Also accepts data:{nodes,links}. |
| \`ScatterChart\` / \`BubbleChart\` | \`data\` ([{x,y,label?,color?,value?}]), \`title\`, \`xLabel\`, \`yLabel\`, \`minX\`, \`maxX\`, \`minY\`, \`maxY\`, \`color\` | Numeric coordinates; bubble area represents required nonnegative value. |
| \`Card\` | \`title\`, \`description\` | Container with optional header |
| \`Stack\` | \`direction\` ("vertical"/"horizontal"), \`gap\`, \`align\`, \`justify\`, \`wrap\` | Flex layout |
| \`Grid\` | \`columns\` (number), \`gap\` | CSS grid layout |
| \`Heading\` | \`text\`, \`level\` (1–6) | Heading element |
| \`Text\` | \`text\`, \`muted\`, \`strong\`, \`small\`, \`code\` | Paragraph |
| \`Badge\` | \`label\`, \`variant\` ("default"/"success"/"warning"/"error"/"info") | Colored badge |
| \`Stat\` | \`value\`, \`label\`, \`format\` ("currency"/"percent"/"number"), \`trend\` | Metric display |
| \`Alert\` | \`title\`, \`message\`, \`variant\` ("info"/"success"/"warning"/"error") | Callout banner |
| \`Button\` | \`label\`, \`variant\` ("default"/"primary"/"danger"), \`action\`, \`actionParams\`, \`icon\`, \`disabled\` | Clickable button |
| \`Divider\` | \`label\` (optional) | Horizontal rule |
| \`KeyValue\` | \`key\`, \`value\` | Label: value row |
| \`Table\` | \`columns\` (strings or \`{header,width,align}\`), \`rows\` (2-D array) | Data table |
| \`List\` | \`items\` (strings or \`{label,description}\`), \`ordered\` | Bullet/numbered list |
| \`Progress\` | \`value\` (0–100), \`label\`, \`variant\` | Progress bar |
| \`Code\` | \`code\`, \`language\` | Syntax-highlighted snippet |
| \`Image\` | \`src\`, \`alt\`, \`width\`, \`height\` | Image from a URL or data URI |
| \`SVG\` | \`markup\` (raw SVG string), \`width\`, \`height\`, \`viewBox\` | Inline SVG — pass the full \`<svg>…</svg>\` as \`markup\`. Use this to render icons, logos, diagrams, or any vector graphic the AI generates. Scripts and event handlers are sanitized automatically. |
| \`Image\` | \`src\`, \`alt\`, \`width\`, \`height\` | Image |
| \`Select\` | \`label\`, \`options\`, \`value\` | Dropdown |
| \`Input\` | \`label\`, \`placeholder\`, \`type\`, \`value\` | Text input |
| \`Tabs\` | \`tabs\` (array of \`{id,label}\`), \`statePath\` | Tabbed layout |
| \`Accordion\` | \`titles\` (array of strings or \`{title,icon,open}\`), \`multiple\`, \`defaultOpen\` | Collapsible sections — children map in order to titles. Use for FAQs, step-by-step reveals, "show the answer" sections |
| \`Disclosure\` | \`label\`/\`showLabel\`, \`hideLabel\`, \`open\` | Single block hidden behind one button (e.g. "Show answer"). Children are the revealed content |
| \`Carousel\` | \`loop\`, \`statePath\` | Cycle through any children — slides |
| \`MediaPlayer\` | \`src\`, \`title\`, \`type\` ("youtube"/"video"/"audio"/"image"), \`poster\`, \`autoplay\` | Embed YouTube / play local video, audio, or image |
| \`Playlist\` | \`title\`, \`items\` (array of \`{src,title,type,description,duration,thumbnail}\`), \`layout\` ("stack"/"side"/"grid"), \`autoplay\`, \`statePath\` | Browsable playlist with inline player. Use \`layout:"grid"\` for search results / YouTube playlists (3 tiles per row). |

### Chart data rules
Use only documented component names and data shapes, not React/Recharts child components. New visualizers include "View chart data" for inspecting exact values. Use source data; label demonstration data as illustrative and never fabricate measured scores.

\`\`\`gen-ui
{"root":"radar","elements":{"radar":{"type":"RadarChart","props":{"title":"Illustrative exposure scores","min":0,"max":5,"selectionStatePath":"/selection","action":"prefill_chat","actionParams":{"text":{"$template":"Explain the \${/selection/label} score of \${/selection/value}."}},"data":[{"label":"Identity","value":4},{"label":"Network","value":2},{"label":"Endpoints","value":3},{"label":"Data","value":1}]},"children":[]}}}
\`\`\`

### Chart interactions
All charts have hover/focus tooltips, arrow-key navigation, Enter/Space selection, a pinned value summary, and Clear selection/Escape. Radar legend buttons toggle series visibility.

Set \`selectionStatePath:"/selection"\` to write the selected datum to state (null on clear). The object includes \`index\`, \`label\`, and chart-specific \`value\`, \`series\`/\`seriesIndex\`, \`x\`/\`y\`, or Sankey \`kind\`, \`source\`/\`target\` for flows and \`id\` for nodes. Bind other components to this state for connected views.

Selection state is a snapshot; updated data does not silently select a different point. Optional \`action\` + \`actionParams\` use the Button action vocabulary. Templates resolve AFTER selection is written, as shown above. Prefer \`prefill_chat\` for a user-reviewable follow-up or \`explore_into\` for drill-downs. Do not promise unwired cross-chart filtering.

### Actions (Button.action)
\`setState\` · \`toggle_visible\` · \`copy_text\` · \`open_url\`

### Dynamic props
- \`{ "$state": "/path" }\` — read state
- \`{ "$bindState": "/path" }\` — two-way bind (Input / Select)
- \`{ "$template": "Hello \${/name}!" }\` — string interpolation
- \`{ "$cond": {"$state":"/x"}, "eq": true, "$then": "A", "$else": "B" }\` — conditional

### Example — dashboard card
\`\`\`gen-ui
{
  "root": "card",
  "elements": {
    "card": { "type": "Card", "props": { "title": "Q1 Metrics" }, "children": ["grid"] },
    "grid": { "type": "Grid", "props": { "columns": 3, "gap": 12 }, "children": ["s1","s2","s3"] },
    "s1": { "type": "Stat", "props": { "value": "128400", "label": "Revenue", "format": "currency", "trend": 12 }, "children": [] },
    "s2": { "type": "Stat", "props": { "value": "94", "label": "NPS", "format": "number", "trend": -2 }, "children": [] },
    "s3": { "type": "Stat", "props": { "value": "73", "label": "CSAT", "format": "percent", "trend": 5 }, "children": [] }
  }
}
\`\`\`

### Example — YouTube video + media player
\`\`\`gen-ui
{
  "root": "player",
  "elements": {
    "player": { "type": "MediaPlayer", "props": { "src": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "title": "Never Gonna Give You Up" }, "children": [] }
  }
}
\`\`\`

### Example — image/video carousel
\`\`\`gen-ui
{
  "root": "carousel",
  "elements": {
    "carousel": { "type": "Carousel", "props": { "loop": true }, "children": ["s1","s2","s3"] },
    "s1": { "type": "MediaPlayer", "props": { "src": "https://www.youtube.com/watch?v=VIDEO_ID_1", "title": "Clip 1" }, "children": [] },
    "s2": { "type": "MediaPlayer", "props": { "src": "https://www.youtube.com/watch?v=VIDEO_ID_2", "title": "Clip 2" }, "children": [] },
    "s3": { "type": "Image",       "props": { "src": "https://example.com/photo.jpg", "alt": "Photo" }, "children": [] }
  }
}
\`\`\`

### Example — video playlist from folder
\`\`\`gen-ui
{
  "root": "pl",
  "elements": {
    "pl": {
      "type": "Playlist",
      "props": {
        "title": "Screen Recordings",
        "layout": "side",
        "items": [
          { "src": "file:///Users/you/Desktop/Screen Recordings/Screen Recording 2025-10-28 at 9.43.19 AM.mov", "title": "Recording Oct 28", "duration": "~4 min", "type": "video" },
          { "src": "file:///Users/you/Desktop/Screen Recordings/ArtifactPanel.mov", "title": "Artifact Panel Demo", "duration": "2 min", "type": "video" }
        ]
      },
      "children": []
    }
  }
}
\`\`\`

### Media type auto-detection (Playlist / MediaPlayer)
- Audio/video \`src\` must be a tool-returned playable media URL, never an HTML song/share page. For Suno, retrieve the selected track's playback URL with the advertised read-only \`audio-retrieve\` tool after library search; \`https://suno.com/song/<id>\` is not audio. Never invent CDN URLs or spend download credits without approval. If playback is unavailable, explain why and offer an \`open_url\` Button to the provider page instead.
- YouTube URL → \`youtube\` (embedded iframe, thumbnail auto-fetched)
- \`.mp3 .wav .ogg .aac .m4a .flac\` → \`audio\`
- \`.png .jpg .jpeg .gif .webp .svg\` → \`image\`
- Everything else (including \`.mov .mp4 .webm\`) → \`video\`
- \`file://\` paths work for local files (video, audio, image)
- Force type explicitly with \`"type": "video"|"audio"|"image"|"youtube"\`

### Playlist layout guidance
- \`layout: "grid"\` — **use this for search results**, YouTube playlist browsing, image galleries. Shows 3 tiles per row with thumbnails, title clicks open the player above.
- \`layout: "side"\` — narrow sidebar list + large player. Best for ≤10 items you'll play sequentially.
- \`layout: "stack"\` (default) — player on top, vertical list below. Good for audio tracks or small counts.`.trim();

// Attach to window so chat.js can include it in the system prompt
window.GEN_UI_CATALOG_PROMPT = GEN_UI_CATALOG_PROMPT;
