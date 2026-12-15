(function() {
  'use strict';

  var views = new Map();
  var rowState = new WeakMap();
  var positions = new Map();
  var frame = null;
  var scroller = null;
  var selectedInMessages = false;
  var GAP = 16;
  var observer = new ResizeObserver(schedule);

  function schedule() {
    if (frame !== null) return;
    frame = requestAnimationFrame(function() {
      frame = null;
      views.forEach(function(view) { layout(view); });
    });
  }

  function selectionChanged() {
    var selection = window.getSelection();
    var inside = !!(selection && !selection.isCollapsed &&
      (scroller.contains(selection.anchorNode) || scroller.contains(selection.focusNode)));
    if (inside || selectedInMessages) schedule();
    selectedInMessages = inside;
  }

  function conversationFocusChanged(event) {
    if (scroller.contains(event.target)) schedule();
  }

  function stateFor(message) {
    if (!message || typeof message !== 'object') return {};
    if (!rowState.has(message)) rowState.set(message, {});
    return rowState.get(message);
  }

  function move(parent, node, before) {
    if (node.parentNode === parent && node.nextSibling === before) return;
    if (parent.moveBefore && parent.isConnected && node.isConnected) parent.moveBefore(node, before);
    else parent.insertBefore(node, before);
  }

  function pinned(node) {
    var conversation = node.closest('[data-conv-messages]');
    var visible = !conversation || conversation.style.display !== 'none';
    if (node.dataset.streamingLive === '1' || (visible && node.contains(document.activeElement))) return true;
    var selection = window.getSelection();
    if (visible && selection && !selection.isCollapsed &&
        (node.contains(selection.anchorNode) || node.contains(selection.focusNode))) return true;
    if (node.querySelector('iframe, canvas, .bot-block-options, .wf-block.writing, .shell-exec-result.running, input[type="password"], input[type="file"]')) return true;
    return Array.from(node.querySelectorAll('video, audio')).some(function(media) { return !media.paused; });
  }

  function saveRow(record) {
    var node = record.node;
    var saved = stateFor(record.message);
    saved.controls = Array.from(node.querySelectorAll('input:not([type="file"]):not([type="password"]), textarea, select')).map(function(el) {
      return { value: el.value, checked: el.checked, selectedIndex: el.selectedIndex };
    });
    saved.disclosures = Array.from(node.querySelectorAll('details, [data-open], [data-expanded], [aria-expanded], [data-steps-expanded]')).map(function(el) {
      return {
        open: el.open, dataOpen: el.dataset.open, expanded: el.dataset.expanded,
        aria: el.getAttribute('aria-expanded'), steps: el.dataset.stepsExpanded,
      };
    });
    saved.genUI = Array.from(node.querySelectorAll('.gui-root')).map(function(el) {
      return el._genUiState ? el._genUiState.snapshot() : null;
    });
    saved.media = Array.from(node.querySelectorAll('video, audio')).map(function(el) {
      return { time: el.currentTime, volume: el.volume, muted: el.muted, rate: el.playbackRate };
    });
  }

  function restoreRow(record) {
    var node = record.node;
    var saved = stateFor(record.message);
    node.querySelectorAll('input:not([type="file"]):not([type="password"]), textarea, select').forEach(function(el, index) {
      var value = (saved.controls || [])[index];
      if (!value) return;
      el.value = value.value;
      if (typeof value.checked === 'boolean') el.checked = value.checked;
      if (typeof value.selectedIndex === 'number') el.selectedIndex = value.selectedIndex;
    });
    node.querySelectorAll('details, [data-open], [data-expanded], [aria-expanded], [data-steps-expanded]').forEach(function(el, index) {
      var value = (saved.disclosures || [])[index];
      if (!value) return;
      if (typeof value.open === 'boolean') el.open = value.open;
      if (value.dataOpen !== undefined) el.dataset.open = value.dataOpen;
      if (value.expanded !== undefined) el.dataset.expanded = value.expanded;
      if (value.aria !== null) el.setAttribute('aria-expanded', value.aria);
      if (value.steps !== undefined) el.dataset.stepsExpanded = value.steps;
    });
    node.querySelectorAll('video, audio').forEach(function(el, index) {
      var value = (saved.media || [])[index];
      if (!value) return;
      el.currentTime = value.time;
      el.volume = value.volume;
      el.muted = value.muted;
      el.playbackRate = value.rate;
    });
    if (record.message && record.message.plan && window.renderPlanPanel) window.renderPlanPanel(node, record.message.plan, false);
    if (typeof applyActivityStepLimit === 'function') {
      node.querySelectorAll('.tool-activity-body').forEach(function(body) { applyActivityStepLimit(body, true); });
    }
  }

  function release(record) {
    if (!record.node) return;
    saveRow(record);
    observer.unobserve(record.node);
    if (typeof releaseMarkdownResources === 'function') releaseMarkdownResources(record.node);
    if (typeof releaseGenUIResources === 'function') releaseGenUIResources(record.node);
    record.node.querySelectorAll('video, audio').forEach(function(media) {
      media.pause();
      media.removeAttribute('src');
      media.querySelectorAll('source').forEach(function(source) { source.removeAttribute('src'); });
      media.load();
    });
    record.node.remove();
    record.node = null;
  }

  function offsets(view) {
    var result = [0];
    view.rows.forEach(function(row) { result.push(result[result.length - 1] + row.height); });
    return result;
  }

  function indexAt(values, position) {
    var low = 0, high = values.length - 1;
    while (low < high) {
      var mid = Math.floor((low + high + 1) / 2);
      if (values[mid] <= position) low = mid;
      else high = mid - 1;
    }
    return Math.min(low, values.length - 2);
  }

  function active(view) { return view.id === state.currentId && view.root.style.display !== 'none'; }

  function anchor(view) {
    if (!view.rows.length) return null;
    var values = offsets(view);
    var y = Math.max(0, scroller.getBoundingClientRect().top - view.list.getBoundingClientRect().top);
    var index = Math.max(0, indexAt(values, y));
    return { message: view.rows[index].message, offset: y - values[index] };
  }

  function layout(view) {
    if (!view.root.isConnected) return;
    if (!active(view)) {
      view.rows.forEach(function(row) { if (row.node && !pinned(row.node)) release(row); });
      return;
    }
    var following = !view.restore && !view.pendingAnchor &&
      (typeof _userScrolledUp === 'undefined' ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 1 : !_userScrolledUp);
    var saved = view.restore || view.pendingAnchor || anchor(view);
    view.restore = view.pendingAnchor = null;
    var values = offsets(view);
    var savedIndex = saved ? view.rows.findIndex(function(row) { return row.message === saved.message; }) : -1;
    var y = following ? Math.max(0, values[values.length - 1] - scroller.clientHeight) :
      savedIndex >= 0 ? values[savedIndex] + saved.offset :
      Math.max(0, scroller.getBoundingClientRect().top - view.list.getBoundingClientRect().top);
    var start = Math.max(0, indexAt(values, y - scroller.clientHeight));
    var end = Math.max(start, indexAt(values, y + scroller.clientHeight * 2));
    var lastAssistant = -1;
    view.rows.forEach(function(row, index) { if (row.message && row.message.role === 'assistant') lastAssistant = index; });
    view.rows.forEach(function(row, index) {
      var keep = (index >= start && index <= end) || index === view.rows.length - 1 ||
        index === lastAssistant || row === view.searchRow || (row.node && pinned(row.node));
      if (!keep) { release(row); return; }
      if (!row.node) {
        row.node = view.render(row.message, view.list);
        if (!row.node) return;
        row.node.classList.add('conv-viewport-row');
        move(view.list, row.node, view.end);
        restoreRow(row);
        observer.observe(row.node);
      }
    });
    view.rows.forEach(function(row) {
      if (!row.node) return;
      var height = row.node.getBoundingClientRect().height;
      if (height > 0) row.height = stateFor(row.message).height = height + GAP;
    });
    values = offsets(view);
    var before = view.end;
    for (var i = view.rows.length - 1; i >= 0; i--) {
      var row = view.rows[i];
      if (!row.node) continue;
      move(view.list, row.node, before);
      row.node.style.top = values[i] + 'px';
      before = row.node;
    }
    view.list.style.height = values[values.length - 1] + 'px';
    if (following) scroller.scrollTop = scroller.scrollHeight;
    else if (savedIndex >= 0) {
      var nextY = values[savedIndex] + saved.offset;
      var currentY = scroller.getBoundingClientRect().top - view.list.getBoundingClientRect().top;
      scroller.scrollTop += nextY - currentY;
    }
  }

  function mount(id, root, messages, render) {
    if (!scroller) {
      scroller = document.getElementById('messages');
      scroller.classList.add('conv-virtual-scroll');
      scroller.addEventListener('scroll', schedule, { passive: true });
      observer.observe(scroller);
      document.addEventListener('selectionchange', selectionChanged);
      document.addEventListener('focusin', conversationFocusChanged);
      document.addEventListener('focusout', conversationFocusChanged);
    }
    var view = views.get(id);
    if (!view) {
      var list = document.createElement('div');
      list.className = 'conv-message-list';
      var end = document.createElement('div');
      end.hidden = true;
      list.appendChild(end);
      root.insertBefore(list, root.firstChild);
      view = { id: id, root: root, list: list, end: end, rows: [], render: render };
      views.set(id, view);
    }
    if (active(view) && !view.pendingAnchor) view.pendingAnchor = anchor(view);
    var previous = new Map();
    view.rows.forEach(function(row) {
      if (!previous.has(row.message)) previous.set(row.message, []);
      previous.get(row.message).push(row);
    });
    view.rows = messages.map(function(message) {
      var queue = previous.get(message);
      var row = queue && queue.shift();
      return row || { message: message, node: null, height: stateFor(message).height || 160 };
    });
    previous.forEach(function(queue) { queue.forEach(release); });
    schedule();
    return view;
  }

  function track(id, message, node) {
    var view = views.get(id);
    if (!view) return;
    var row = view.rows.find(function(item) { return item.message === message; });
    if (!row) return;
    if (row.node && row.node !== node) release(row);
    row.node = node;
    node.classList.add('conv-viewport-row');
    move(view.list, node, view.end);
    observer.observe(node);
    schedule();
  }

  function savePosition(id) {
    var view = views.get(id);
    if (view && active(view)) positions.set(id, {
      anchor: anchor(view),
      bottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 1,
    });
  }

  function restorePosition(id) {
    var view = views.get(id), saved = positions.get(id);
    if (!view || !saved || saved.bottom || !saved.anchor) return false;
    view.restore = saved.anchor;
    if (typeof _userScrolledUp !== 'undefined') _userScrolledUp = true;
    schedule();
    return true;
  }

  function dispose(id) {
    var view = views.get(id);
    if (!view) {
      if (!getConv(id)) positions.delete(id);
      return;
    }
    view.rows.forEach(release);
    view.list.remove();
    views.delete(id);
    var conv = getConv(id), saved = positions.get(id);
    if (!conv || (saved && saved.anchor &&
        !(conv.messages || []).includes(saved.anchor.message) &&
        !(conv.archivedMessages || []).includes(saved.anchor.message))) positions.delete(id);
  }

  function normalize(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  }

  window.faunaConversationViewport = {
    mount: mount, track: track, stateFor: stateFor,
    savePosition: savePosition, restorePosition: restorePosition, dispose: dispose,
    refresh: schedule,
    hasPinned: function(root) { return Array.from(root.querySelectorAll('.msg')).some(pinned); },
    search: function(id, needle) {
      var view = views.get(id);
      if (!view) return [];
      var query = normalize(needle);
      if (!query) return [];
      return view.rows.map(function(row) {
        var content = row.message && row.message.content;
        if (Array.isArray(content)) content = content.filter(function(part) { return part.type === 'text'; }).map(function(part) { return part.text; }).join('\n');
        var count = normalize(content).split(query).length - 1;
        return { row: row, view: view, count: count };
      }).filter(function(result) { return result.count > 0; });
    },
    reveal: function(result) {
      result.view.searchRow = result.row;
      result.view.restore = { message: result.row.message, offset: 0 };
      if (typeof _userScrolledUp !== 'undefined') _userScrolledUp = true;
      layout(result.view);
      return result.row.node;
    },
    clearSearch: function() {
      views.forEach(function(view) { view.searchRow = null; });
      schedule();
    },
  };
})();
