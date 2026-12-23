var _runsRefreshTimer = null;
var _selectedRunId = null;

function _runEsc(value) {
  return typeof escHtml === 'function' ? escHtml(String(value == null ? '' : value)) : String(value == null ? '' : value);
}

function _runDuration(run) {
  var end = run.completedAt || run.updatedAt || Date.now();
  var seconds = Math.max(0, Math.round((end - run.createdAt) / 1000));
  return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's';
}

function _runDiagnostics(summary, events) {
  var run = summary.run || {};
  var profile = run.requestProfile || {};
  var budgetEvent = events.filter(function(event) { return event.type === 'prompt.budget'; }).slice(-1)[0];
  var allocation = (budgetEvent && budgetEvent.data && budgetEvent.data.allocation) || {};
  var cacheEvent = events.filter(function(event) { return event.type === 'cache.lookup'; }).slice(-1)[0];
  var cache = (cacheEvent && cacheEvent.data) || {};
  var evidenceCount = events.filter(function(event) { return event.type === 'evidence.stored'; }).length;
  var degraded = events.filter(function(event) {
    var data = event.data || {};
    return data.status === 'partial' || data.status === 'unavailable' || data.reason === 'stale';
  }).slice(-1)[0];
  var validation = summary.validation || [];
  var validationText = validation.length ? validation.map(function(item) { return item.status || item.kind || 'required'; }).join(', ') : 'not applicable';
  var validationReason = validation.map(function(item) { return item.reason; }).filter(Boolean).join('; ');
  var diagnostics = [
    ['Profile', [profile.taskKind, profile.mode, profile.freshness].filter(Boolean).join(' · ') || 'legacy'],
    ['Schema budget', allocation.categories ? (allocation.categories.schemas || 0) + ' tokens' : 'not recorded'],
    ['Prompt budget', allocation.ceiling ? (allocation.estimatedTotal || 0) + ' / ' + allocation.ceiling + ' tokens' : 'not recorded'],
    ['Cache', cache.outcome ? cache.outcome + ' · ' + (cache.reason || 'fresh') : 'not used'],
    ['Evidence', evidenceCount + (evidenceCount === 1 ? ' source' : ' sources')],
    ['Validation', validationText + (validationReason ? ' · ' + validationReason : '')],
    ['Result quality', run.interruption ? 'Interrupted' : degraded ? ((degraded.data || {}).status || (degraded.data || {}).reason) : 'complete']
  ];
  if (run.interruption?.unsettled?.length) {
    diagnostics.push(['Check before retrying', run.interruption.unsettled.map(action => action.toolName).join(', ')]);
  }
  if (run.generation > 1) diagnostics.push(['Execution attempt', run.generation]);
  if (run.status === 'interrupted') diagnostics.push(['Recovery', 'Paused at shutdown. Review the original chat.']);
  if (run.interruption?.reason === 'runner_exited') diagnostics.push(['Recovery', 'Host exited. Check the last action before retrying.']);
  if (run.interruption?.reconciled?.length) {
    diagnostics.push(['File content matched on restart', run.interruption.reconciled.length]);
  }
  return '<div class="run-diagnostics">' + diagnostics.map(function(item) {
    return '<div><span>' + _runEsc(item[0]) + '</span><strong title="' + _runEsc(item[1]) + '">' + _runEsc(item[1]) + '</strong></div>';
  }).join('') + '</div>';
}

function openRunsPage() {
  openDeveloperTools('runs');
}

function startRunsRefresh() {
  stopRunsRefresh();
  renderRunsPage();
  _runsRefreshTimer = setInterval(function() {
    if (window.__faunaCurrentPage !== 'settings') {
      stopRunsRefresh();
      return;
    }
    renderRunsPage(true);
  }, 3000);
}

function stopRunsRefresh() {
  if (_runsRefreshTimer) clearInterval(_runsRefreshTimer);
  _runsRefreshTimer = null;
}

function pendingToolApproval(run) {
  return run.status === 'paused' && run.pause?.type === 'approval' && run.pause.status === 'pending'
    && !!run.pause.payload?.toolName && run.pause.expiresAt > Date.now();
}

function showRunApproval(trace, run) {
  if (!pendingToolApproval(run)) return;
  var pause = run.pause;
  var section = document.createElement('section');
  section.className = 'trace-event';
  var title = document.createElement('h3');
  title.textContent = 'Permission requested: ' + pause.payload.toolName;
  var detail = document.createElement('p');
  detail.textContent = 'Project: ' + (run.projectId || 'Quick Chat') + ' · Conversation: ' + run.conversationId
    + ' · Expires ' + new Date(pause.expiresAt).toLocaleTimeString();
  var preview = document.createElement('pre');
  preview.textContent = JSON.stringify(pause.payload.args, null, 2);
  section.append(title, detail, preview);
  ['deny', 'allow'].forEach(function(decision) {
    var button = document.createElement('button');
    button.className = 'settings-row-btn';
    button.textContent = decision === 'allow' ? 'Allow once' : 'Deny';
    button.onclick = async function() {
      if (_selectedRunId !== run.id || !section.isConnected) return;
      section.querySelectorAll('button').forEach(b => { b.disabled = true; });
      try {
        var response = await fetch('/api/agent-runs/' + encodeURIComponent(run.id) + '/pauses/' + encodeURIComponent(pause.id) + '/resolve', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision })
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
      } catch (error) {
        showToast('Permission decision not confirmed: ' + error.message);
        trace.dataset.approval = '';
      }
      renderRunsPage(true);
    };
    section.appendChild(button);
  });
  trace.querySelector('.trace-events').before(section);
}

async function renderRunsPage(silent) {
  var list = document.getElementById('runs-list');
  var summaryEl = document.getElementById('runs-summary');
  if (!list || !summaryEl) return;
  if (!silent) list.innerHTML = '<div class="runs-empty"><i class="ti ti-loader-2"></i> Loading runs...</div>';
  try {
    var responses = await Promise.all([fetch('/api/agent-runs'), fetch('/api/agent-runs/analytics')]);
    if (!responses[0].ok || !responses[1].ok) throw new Error('Run data unavailable');
    var runs = await responses[0].json();
    var analytics = await responses[1].json();
    runs.sort((a, b) => Number(pendingToolApproval(b)) - Number(pendingToolApproval(a)));
    var query = ((document.getElementById('runs-filter') || {}).value || '').trim().toLowerCase();
    if (query) runs = runs.filter(function(run) { return JSON.stringify(run).toLowerCase().indexOf(query) >= 0; });
    summaryEl.innerHTML = [
      ['Runs', analytics.runs], ['Active', analytics.active], ['Completed', analytics.completed],
      ['Failed', analytics.failed], ['Tool calls', analytics.toolCalls], ['Tokens', (analytics.promptTokens || 0) + (analytics.completionTokens || 0)]
    ].map(function(item) { return '<div><span>' + item[0] + '</span><strong>' + (item[1] || 0) + '</strong></div>'; }).join('');
    list.innerHTML = runs.map(function(run) {
      return '<button class="run-row' + (run.id === _selectedRunId ? ' active' : '') + '" type="button" onclick="openRunTrace(\'' + _runEsc(run.id) + '\')">' +
        '<span class="run-status status-' + _runEsc(run.status) + '"></span><span class="run-row-main"><strong>' + _runEsc(run.agentName || run.kind || 'Run') + '</strong><small>' + _runEsc(run.id) + '</small></span>' +
        '<span class="run-row-meta"><b>' + (pendingToolApproval(run) ? 'Needs approval' : _runEsc(run.status)) + '</b><small>' + _runDuration(run) + '</small></span></button>';
    }).join('') || '<div class="runs-empty">No matching runs.</div>';
    if (_selectedRunId) openRunTrace(_selectedRunId, true);
  } catch (error) {
    list.innerHTML = '<div class="runs-empty runs-error">' + _runEsc(error.message) + '</div>';
  }
}

function addEvidenceViewer(container, runId, eventId) {
  var button = document.createElement('button');
  button.className = 'settings-row-btn';
  button.textContent = 'View saved output';
  var preview = document.createElement('pre');
  preview.hidden = true;
  var offset = 0;
  button.onclick = async function() {
    button.disabled = true;
    preview.hidden = false;
    preview.textContent = 'Loading saved output...';
    try {
      var response = await fetch('/api/agent-runs/' + encodeURIComponent(runId) + '/evidence/' + eventId + '?offset=' + offset);
      var page = await response.json();
      if (!response.ok) throw new Error(page.error || 'Saved output unavailable.');
      preview.textContent = 'Bytes ' + page.offset + '-' + page.endOffset + ' of ' + page.totalBytes + '\n' + page.content;
      offset = page.nextOffset || 0;
      button.textContent = page.hasMore ? 'Next page' : 'Back to start';
      button.hidden = page.complete;
    } catch (error) {
      preview.textContent = error.message;
      button.textContent = 'Retry';
    } finally {
      button.disabled = false;
    }
  };
  container.append(button, preview);
}

async function openRunTrace(runId, silent) {
  _selectedRunId = runId;
  var trace = document.getElementById('run-trace');
  if (!trace) return;
  if (!silent) trace.innerHTML = '<div class="runs-empty"><i class="ti ti-loader-2"></i> Loading trace...</div>';
  try {
    var responses = await Promise.all([
      fetch('/api/agent-runs/' + encodeURIComponent(runId)),
      fetch('/api/agent-runs/' + encodeURIComponent(runId) + '/events')
    ]);
    if (!responses[0].ok || !responses[1].ok) throw new Error('Trace unavailable');
    var summary = await responses[0].json();
    var events = await responses[1].json();
    if (_selectedRunId !== runId) return;
    var run = summary.run;
    if (silent && trace.querySelector('details[open]') && !pendingToolApproval(run) && !trace.dataset.approval) return;
    if (silent && pendingToolApproval(run) && trace.dataset.approval === run.pause.id) return;
    trace.dataset.approval = pendingToolApproval(run) ? run.pause.id : '';
    trace.innerHTML = '<div class="run-trace-header"><div><span class="run-kind">' + _runEsc(run.kind) + '</span><h2>' + _runEsc(run.agentName || run.id) + '</h2><p>' + _runEsc(run.status) + ' · ' + _runDuration(run) + ' · ' + events.length + ' events</p></div>' +
      '<div class="runs-actions"><a class="settings-row-btn" href="/api/agent-runs/' + encodeURIComponent(runId) + '/export?format=json" download><i class="ti ti-download"></i> JSON</a>' +
      '<a class="settings-row-btn" href="/api/agent-runs/' + encodeURIComponent(runId) + '/export?format=transcript" download><i class="ti ti-file-description"></i> Transcript v2</a>' +
      '<a class="settings-row-btn" href="/api/agent-runs/' + encodeURIComponent(runId) + '/export?format=otlp" download><i class="ti ti-wave-sine"></i> OTLP</a></div></div>' +
      _runDiagnostics(summary, events) +
      '<div class="trace-events">' + events.map(function(event) {
        return '<details class="trace-event"><summary><span>#' + event.id + '</span><strong>' + _runEsc(event.type) + '</strong><time>' + new Date(event.ts).toLocaleTimeString() + '</time></summary>' +
          '<pre>' + _runEsc(JSON.stringify(event.data || {}, null, 2)) + '</pre></details>';
      }).join('') + '</div>';
    var entries = trace.querySelectorAll('.trace-events details');
    events.forEach(function(event, index) {
      if (event.type === 'evidence.stored') addEvidenceViewer(entries[index], runId, event.id);
    });
    showRunApproval(trace, run);
  } catch (error) {
    if (_selectedRunId !== runId) return;
    trace.dataset.approval = '';
    trace.innerHTML = '<div class="runs-empty runs-error">' + _runEsc(error.message) + '</div>';
  }
}
