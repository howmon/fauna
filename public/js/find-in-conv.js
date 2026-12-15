// ── Find in conversation ─────────────────────────────────────────────────
// Cmd/Ctrl+F opens an in-page search bar that highlights matches inside the
// currently visible conversation. Esc closes it. Enter / Shift+Enter cycle
// through matches. The bar is rendered lazily once, then re-used.
//
// Implementation notes:
//   * We don't lean on the browser's native find (which Electron disables in
//     packaged apps and also can't scope to the visible conv DOM).
//   * Highlight only the current matching virtual row. Unwrap marks without
//     replacing interactive DOM or retaining snapshots of recycled messages.
//   * Search is plain-substring, case-insensitive. No regex (too easy to
//     foot-gun for a chat search) but we strip diacritics on both sides so
//     "cafe" finds "café".

(function () {
  'use strict';

  // Elements where highlighting could break behaviour. We skip them entirely.
  var SKIP_SELECTOR = 'script, style, .find-bar, mark.find-hit, button, input, textarea, select, code .hljs-keyword, .copy-btn, .ti';

  var bar           = null;
  var input         = null;
  var counter       = null;
  var prevBtn       = null;
  var nextBtn       = null;
  var closeBtn      = null;

  // Highlight bookkeeping
  var hits          = [];                 // Array<HTMLElement> (mark.find-hit)
  var currentIdx    = -1;
  var searchRows    = [];
  var searchRowIdx  = -1;
  var searchDebounce = null;

  function _norm(s) {
    return String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  function _activeConvInner() {
    var inner = document.getElementById('messages-inner');
    if (!inner) return null;
    // Conversation containers are direct children, hidden via display:none.
    var visible = Array.from(inner.children).find(function (c) {
      return c.style.display !== 'none';
    });
    return visible || null;
  }

  function _ensureBar() {
    if (bar) return bar;
    bar = document.createElement('div');
    bar.className = 'find-bar hidden';
    bar.setAttribute('role', 'search');
    bar.innerHTML =
      '<i class="ti ti-search"></i>' +
      '<input type="search" placeholder="Find in conversation" aria-label="Find in conversation" autocomplete="off" />' +
      '<span class="find-count" aria-live="polite">0/0</span>' +
      '<button type="button" class="find-btn" data-act="prev" title="Previous (Shift+Enter)" aria-label="Previous match"><i class="ti ti-chevron-up"></i></button>' +
      '<button type="button" class="find-btn" data-act="next" title="Next (Enter)" aria-label="Next match"><i class="ti ti-chevron-down"></i></button>' +
      '<button type="button" class="find-btn" data-act="close" title="Close (Esc)" aria-label="Close find"><i class="ti ti-x"></i></button>';
    // Mount on <body> with position:fixed (see styles.css .find-bar) so the
    // bar stays visible regardless of how far the messages pane is
    // scrolled. Previously the bar lived inside #messages (a scrollable
    // container) and would scroll off-screen the moment we navigated to a
    // match — which also broke the perception that "find isn't focusing
    // to the found items".
    document.body.appendChild(bar);

    input    = bar.querySelector('input');
    counter  = bar.querySelector('.find-count');
    prevBtn  = bar.querySelector('[data-act="prev"]');
    nextBtn  = bar.querySelector('[data-act="next"]');
    closeBtn = bar.querySelector('[data-act="close"]');

    input.addEventListener('input', function () {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(_runSearch, 80);
    });
    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') { ev.preventDefault(); close(); return; }
      if (ev.key === 'Enter') {
        ev.preventDefault();
        if (ev.shiftKey) _step(-1); else _step(1);
      }
    });
    prevBtn .addEventListener('click', function () { _step(-1); input.focus(); });
    nextBtn .addEventListener('click', function () { _step( 1); input.focus(); });
    closeBtn.addEventListener('click', close);

    return bar;
  }

  function _clearHighlights() {
    hits.forEach(function(mark) {
      var parent = mark.parentNode;
      if (!parent) return;
      mark.replaceWith(document.createTextNode(mark.textContent));
      parent.normalize();
    });
    hits     = [];
    currentIdx = -1;
  }

  function _highlight(root, needle) {
    if (!root || !needle) return;
    var needleNorm = _norm(needle);
    if (!needleNorm) return;

    // Collect text within message bodies without replacing interactive elements.
    var bodies = root.querySelectorAll('.msg-body, .reasoning-panel, .think-text');
    if (!bodies.length) {
      // Fall back to direct children in case the conv has custom markup.
      bodies = root.querySelectorAll('*');
    }
    bodies.forEach(function (body) {
      // Walk text nodes within this body.
      var walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
        acceptNode: function (n) {
          if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          // Skip nodes inside elements we shouldn't touch.
          var p = n.parentElement;
          while (p && p !== body) {
            if (p.matches && p.matches(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
            p = p.parentElement;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      var nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      if (!nodes.length) return;

      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        var text = node.nodeValue;
        var textNorm = _norm(text);
        if (textNorm.indexOf(needleNorm) < 0) continue;
        // Replace text nodes only; controls and their listeners stay intact.
        var frag = document.createDocumentFragment();
        var rest = text;
        var restNorm = textNorm;
        while (true) {
          var idx = restNorm.indexOf(needleNorm);
          if (idx < 0) {
            if (rest) frag.appendChild(document.createTextNode(rest));
            break;
          }
          if (idx > 0) frag.appendChild(document.createTextNode(rest.slice(0, idx)));
          var mk = document.createElement('mark');
          mk.className = 'find-hit';
          mk.textContent = rest.substr(idx, needle.length);
          frag.appendChild(mk);
          rest     = rest.slice(idx + needle.length);
          restNorm = restNorm.slice(idx + needleNorm.length);
        }
        try { node.parentNode.replaceChild(frag, node); } catch (_) {}
      }
    });

    hits = Array.from(root.querySelectorAll('mark.find-hit'));
  }

  function _runSearch() {
    if (!bar) return;
    _clearHighlights();
    searchRows = [];
    searchRowIdx = -1;
    if (window.faunaConversationViewport) window.faunaConversationViewport.clearSearch();
    var needle = (input.value || '').trim();
    var root   = _activeConvInner();
    if (!needle || !root) {
      counter.textContent = needle ? '0/0' : '';
      counter.classList.toggle('find-no-hits', !!needle);
      return;
    }
    if (window.faunaConversationViewport) {
      searchRows = window.faunaConversationViewport.search(state.currentId, needle);
      if (searchRows.length) {
        _showVirtualRow(0, 1);
        return;
      }
    }
    _highlight(root, needle);
    if (!hits.length) {
      counter.textContent = '0/0';
      counter.classList.add('find-no-hits');
      return;
    }
    counter.classList.remove('find-no-hits');
    currentIdx = 0;
    _focusCurrent();
  }

  function _step(dir) {
    if (!hits.length) return;
    if (searchRows.length) {
      var next = currentIdx + dir;
      if (next < 0 || next >= hits.length) {
        _showVirtualRow((searchRowIdx + dir + searchRows.length) % searchRows.length, dir);
        return;
      }
      currentIdx = next;
      _focusCurrent();
      return;
    }
    currentIdx = (currentIdx + dir + hits.length) % hits.length;
    _focusCurrent();
  }

  function _showVirtualRow(index, direction) {
    for (var attempt = 0; attempt < searchRows.length; attempt++) {
      _clearHighlights();
      var result = searchRows[index];
      var node = window.faunaConversationViewport.reveal(result);
      _highlight(node, input.value.trim());
      result.count = hits.length;
      if (hits.length) {
        searchRowIdx = index;
        currentIdx = direction < 0 ? hits.length - 1 : 0;
        counter.classList.remove('find-no-hits');
        _focusCurrent();
        return;
      }
      index = (index + direction + searchRows.length) % searchRows.length;
    }
    counter.textContent = '0/0';
    counter.classList.add('find-no-hits');
  }

  function _focusCurrent() {
    if (!hits.length) return;
    for (var i = 0; i < hits.length; i++) hits[i].classList.remove('find-hit-active');
    var cur = hits[currentIdx];
    if (!cur) return;
    cur.classList.add('find-hit-active');
    var before = searchRows.slice(0, searchRowIdx).reduce(function(sum, result) { return sum + result.count; }, 0);
    var total = searchRows.reduce(function(sum, result) { return sum + result.count; }, 0);
    counter.textContent = searchRows.length ? (before + currentIdx + 1) + '/' + total : (currentIdx + 1) + '/' + hits.length;
    _scrollHitIntoView(cur);
  }

  // Centre the hit inside the #messages scroll container. Native
  // scrollIntoView({block:'center'}) is unreliable here — the find-bar
  // overlay (fixed) plus the conversation's own nested layout mean the
  // browser sometimes refuses to scroll, and 'smooth' inside Electron can
  // race with the bar's z-index. Compute the delta ourselves so the
  // active match always lands roughly in the middle of the visible area.
  function _scrollHitIntoView(hit) {
    var container = document.getElementById('messages');
    if (!container || !hit) {
      try { hit.scrollIntoView({ block: 'center' }); } catch (_) {}
      return;
    }
    try {
      var crect = container.getBoundingClientRect();
      var hrect = hit.getBoundingClientRect();
      // Pixel offset of the hit relative to the container's current scroll.
      var hitTopInContainer = (hrect.top - crect.top) + container.scrollTop;
      var target = hitTopInContainer - (container.clientHeight / 2) + (hrect.height / 2);
      target = Math.max(0, Math.min(target, container.scrollHeight - container.clientHeight));
      container.scrollTo({ top: target, behavior: 'smooth' });
    } catch (_) {
      try { hit.scrollIntoView({ block: 'center' }); } catch (__) {}
    }
  }

  function open() {
    _ensureBar();
    bar.classList.remove('hidden');
    // Pre-fill with selection if the user had text selected.
    try {
      var sel = window.getSelection && window.getSelection().toString();
      if (sel && sel.length && sel.length <= 100) input.value = sel;
    } catch (_) {}
    input.focus();
    input.select();
    if (input.value) _runSearch();
  }

  function close(options) {
    if (!bar) return;
    bar.classList.add('hidden');
    _clearHighlights();
    searchRows = [];
    searchRowIdx = -1;
    if (window.faunaConversationViewport) window.faunaConversationViewport.clearSearch();
    if (counter) { counter.textContent = ''; counter.classList.remove('find-no-hits'); }
    // Return focus to the composer if available so typing keeps working.
    var composer = document.getElementById('chat-input');
    if (composer && typeof composer.focus === 'function' && (!options || options.restoreFocus !== false)) composer.focus();
  }

  function toggle() {
    if (bar && !bar.classList.contains('hidden')) close();
    else open();
  }

  // Global Cmd/Ctrl+F handler. We swallow the event so Electron's default
  // browser find (which isn't wired up anyway) doesn't fire.
  document.addEventListener('keydown', function (ev) {
    var isFindKey = (ev.key === 'f' || ev.key === 'F') && (ev.metaKey || ev.ctrlKey) && !ev.altKey;
    if (!isFindKey) return;
    // Don't hijack when the user is in a different context (e.g. agent
    // builder modal with its own search field). Allow opt-out via
    // data-find-opt-out on any ancestor.
    var t = ev.target;
    while (t && t !== document.body) {
      if (t.dataset && t.dataset.findOptOut === 'true') return;
      t = t.parentElement;
    }
    ev.preventDefault();
    open();
  });

  // Also close on Esc anywhere, but only if the bar is open.
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && bar && !bar.classList.contains('hidden')) {
      // Don't fight other Esc handlers if the input is the focused element
      // (the input's own keydown handler already runs first).
      if (document.activeElement === input) return;
      close();
    }
  });

  // Expose minimal API for callers that want a button.
  window.findInConversation = { open: open, close: close, toggle: toggle };
})();
