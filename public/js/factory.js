(function() {
  'use strict';
  var current = null;
  var previousFocus = null;
  function esc(value) {
    return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  async function request(path, method, body) {
    var response = await fetch('/api/projects/' + encodeURIComponent(current.projectId) + '/factory' + path, {
      method: method || 'GET', headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    var result = await response.json();
    if (!response.ok) throw new Error(result.error || ('HTTP ' + response.status));
    return result;
  }
  function message(text, error) {
    var el = document.getElementById('factory-message');
    if (el) { el.textContent = text; el.setAttribute('role', error ? 'alert' : 'status'); }
  }
  function close() {
    document.getElementById('factory-host')?.remove();
    document.removeEventListener('keydown', onKey);
    current = null;
    previousFocus?.focus();
  }
  function onKey(event) {
    if (event.key === 'Escape') { close(); return; }
    if (event.key !== 'Tab') return;
    var elements = Array.from(document.querySelectorAll('#factory-host button:not(:disabled), #factory-host input, #factory-host textarea, #factory-host select, #factory-host summary'))
      .filter(el => el.getClientRects().length);
    var first = elements[0], last = elements[elements.length - 1];
    if (!elements.includes(document.activeElement)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
    else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
  function field(key, label, type, config) {
    return '<label>' + esc(label) + '<input data-setting="' + key + '" type="' + type + '" ' +
      (type === 'checkbox' ? (config[key] ? 'checked' : '') : 'value="' + esc(config[key]) + '"') + '></label>';
  }
  function modelSelect(key, label, config, models, multiple) {
    var selected = multiple ? config[key] : [config[key]];
    var ids = Array.from(new Set(models.map(m => m.id).concat(selected.filter(Boolean))));
    return '<label>' + esc(label) + '<select data-setting="' + key + '" ' + (multiple ? 'multiple size="5"' : '') + '>' +
      (!multiple ? '<option value="">Select a model</option>' : '') +
      ids.map(id => '<option value="' + esc(id) + '"' + (selected.includes(id) ? ' selected' : '') + '>' + esc(id) + '</option>').join('') +
      '</select></label>';
  }
  function render(data) {
    if (!current) return;
    current.data = data;
    var config = data.config;
    var host = document.getElementById('factory-host');
    var focusAction = host.contains(document.activeElement) ? document.activeElement.dataset.action || 'close' : null;
    host.innerHTML = '<div class="kb-modal-backdrop"><section class="kb-modal" role="dialog" aria-modal="true" aria-labelledby="factory-title">' +
      '<div class="kb-modal-head"><h2 id="factory-title">Factory</h2><button class="kb-btn" data-action="close" aria-label="Close Factory">Close</button></div>' +
      '<div class="kb-modal-body"><p>Research ideas, compare independent model grades, and deliver verified features through Kanban on separate branches.</p>' +
      '<p id="factory-message" role="status">' + esc(data.modelError || (data.busy ? 'A Factory operation is running.' : config.enabled ? (config.paused ? 'Paused' : 'Enabled') : 'Disabled')) + '</p>' +
      '<div class="kb-filter-group">' +
      '<button class="kb-btn" data-action="refresh">Refresh status</button>' +
      '<button class="kb-btn" data-action="research"' + (!config.enabled || config.paused || data.busy ? ' disabled' : '') + '>Research now</button>' +
      '<button class="kb-btn" data-action="' + (config.paused ? 'resume' : 'pause') + '">' + (config.paused ? 'Resume' : 'Pause') + '</button>' +
      '<button class="kb-btn" data-action="disable">Disable</button></div>' +
      '<p>Next research: ' + esc(data.nextResearchAt ? new Date(data.nextResearchAt).toLocaleString() : 'When enabled') +
      '<br>Next feature start: ' + esc(data.nextAdmissionAt ? new Date(data.nextAdmissionAt).toLocaleString() : 'Next eligible idea') +
      '<br>Reserved/used tokens today: ' + esc(data.usage.tokens) + ' (' + esc(data.usage.day || 'no usage') + ')</p>' +
      '<details><summary>Project settings and permissions</summary><form id="factory-settings">' +
      '<div class="kb-modal-grid">' +
      field('enabled', 'Enable Factory for this project', 'checkbox', config) +
      field('sourceId', 'Source ID (__rootpath__ for project root)', 'text', config) +
      field('remote', 'Approved Git remote URL', 'text', config) +
      field('baseBranch', 'Base branch', 'text', config) +
      field('researchHours', 'Research interval (hours)', 'number', config) +
      field('developmentHours', 'New feature interval (hours)', 'number', config) +
      modelSelect('gradingModels', 'Independent graders (select 2–5)', config, data.models || [], true) +
      modelSelect('implementationModel', 'Implementation model', config, data.models || []) +
      modelSelect('testerModel', 'Separate tester model', config, data.models || []) +
      '<label>Selection<select data-setting="selectionMode"><option value="automatic">Automatic</option><option value="approval"' + (config.selectionMode === 'approval' ? ' selected' : '') + '>Require idea approval</option></select></label>' +
      ['selectThreshold', 'discardThreshold', 'dailyTokens', 'maxRepairCycles', 'maxRunMinutes', 'devPort'].map(key =>
        field(key, ({ selectThreshold: 'Select threshold / 100', discardThreshold: 'Discard threshold / 100', dailyTokens: 'Daily token cap',
          maxRepairCycles: 'Repair cycles before pause', maxRunMinutes: 'Maximum minutes per run', devPort: 'Preview port (must be free)' })[key], 'number', config)).join('') +
      '</div>' +
      ['goals', 'exclusions', 'setupCommand', 'verifyCommand', 'devCommand'].map(key =>
        '<label class="kb-modal-full">' + esc(({ goals: 'Project goals', exclusions: 'Excluded work', setupCommand: 'Approved setup command (optional)',
          verifyCommand: 'Required check command', devCommand: 'Preview command (listen on PORT, required for UI testing)' })[key]) +
        '<textarea data-setting="' + key + '" rows="2">' + esc(config[key]) + '</textarea></label>').join('') +
      '<p>Repository scripts run with your local account permissions. Approve only repositories and commands you trust. Research sends a project brief to your selected models and public keyword queries to Bing. No numeric search volume is inferred.</p>' +
      field('allowScripts', 'I approve executing the configured repository scripts', 'checkbox', config) +
      field('allowPush', 'I approve commits and pushes to Factory-owned feature branches only', 'checkbox', config) +
      field('browser', 'Allow independent testing in the in-app browser', 'checkbox', config) +
      '<p>One active feature per project. Repairs continue within this slot, independent of the new-feature interval. No default-branch pushes or automatic merges.</p>' +
      '<button class="kb-btn primary" type="submit"' + (data.busy ? ' disabled' : '') + '>Save settings</button></form></details>' +
      '<h3>Ideas</h3>' + (data.ideas.length ? data.ideas.slice().reverse().map(idea =>
        '<details><summary>' + esc(idea.title) + ' — ' + esc(idea.status) + (idea.average != null ? ' · ' + idea.average.toFixed(1) + '/100' : '') + '</summary>' +
        '<p>' + esc(idea.problem) + '</p><p>' + esc(idea.body) + '</p>' +
        '<p role="status">' + esc(idea.error || '') + '</p>' +
        (idea.grades || []).map(g => '<p>' + esc(g.model) + ': ' + g.score.toFixed(1) + ' — ' + esc(g.rationale) + '</p>').join('') +
        '<ul>' + (idea.sources || []).map(s => '<li>' + esc(s.title) + ' — ' + esc(s.url) + '</li>').join('') + '</ul>' +
        (idea.status === 'eligible' ? '<button class="kb-btn" data-action="approve" data-id="' + esc(idea.id) + '">Approve idea</button> ' +
          '<button class="kb-btn" data-action="admit" data-id="' + esc(idea.id) + '">Start feature now</button> ' : '') +
        (['eligible', 'held', 'grading_blocked'].includes(idea.status) ? '<button class="kb-btn" data-action="discard" data-id="' + esc(idea.id) + '">Discard</button>' : '') +
        (idea.status === 'discarded' ? '<button class="kb-btn" data-action="restore" data-id="' + esc(idea.id) + '">Restore idea</button>' : '') +
        (!['selected', 'delivered'].includes(idea.status) ? '<button class="kb-btn" data-action="regrade" data-id="' + esc(idea.id) + '">Re-grade</button>' : '') +
        '</details>').join('') : '<p>No researched ideas yet.</p>') +
      '<h3>Delivery</h3>' + (data.features.length ? data.features.slice().reverse().map(feature =>
        '<details open><summary>' + esc(feature.title) + ' — ' + esc(feature.state) + '</summary>' +
        '<p>Branch: <code>' + esc(feature.branch || 'Not prepared') + '</code><br>Published commit: <code>' + esc(feature.publishedSha || 'Not published') + '</code></p>' +
        '<p>' + esc(feature.error || '') + '</p>' +
        '<ul>' + (feature.pending || []).map(p => '<li>' + esc(p.id + ': ' + p.observed) + '</li>').join('') + '</ul>' +
        (feature.reports || []).map(report => '<details><summary>Independent test — ' + (report.ok ? 'Passed' : 'Incomplete') + '</summary><pre>' +
          esc(JSON.stringify(report.criteria, null, 2)) + '</pre></details>').join('') +
        (!['completed', 'cancelled'].includes(feature.state) ? '<button class="kb-btn" data-action="feature-resume" data-id="' + esc(feature.id) + '">Resume feature</button> ' +
          '<button class="kb-btn" data-action="feature-cancel" data-id="' + esc(feature.id) + '">Cancel feature</button>' : '') +
        '</details>').join('') : '<p>No admitted features.</p>') +
      '<h3>Activity</h3><ol>' + data.events.slice(-20).reverse().map(e => '<li>' + esc(new Date(e.at).toLocaleString()) +
        ' — ' + esc(e.type) + (e.error ? ': ' + esc(e.error) : '') + '</li>').join('') + '</ol>' +
      '</div></section></div>';
    host.querySelector('form').addEventListener('submit', async function(event) {
      event.preventDefault();
      var instance = current;
      var config = {};
      host.querySelectorAll('[data-setting]').forEach(function(input) {
        config[input.dataset.setting] = input.type === 'checkbox' ? input.checked :
          input.multiple ? Array.from(input.selectedOptions).map(o => o.value) :
          input.type === 'number' ? Number(input.value) : input.value;
      });
      try {
        await request('', 'PATCH', { config: config, revision: instance.data.revision });
        if (current === instance) await reload();
      } catch (error) { if (current === instance) message(error.message, true); }
    });
    if (focusAction || document.activeElement === document.body) {
      (host.querySelector('[data-action="' + focusAction + '"]:not(:disabled)') || host.querySelector('[data-action="close"]')).focus();
    }
  }
  async function reload() {
    var instance = current;
    var data = await request('');
    if (current === instance) render(data);
  }
  window.openFactory = async function(projectId) {
    if (!projectId) return;
    close();
    previousFocus = document.activeElement;
    current = { projectId: projectId };
    var instance = current;
    var host = document.createElement('div');
    host.id = 'factory-host';
    host.innerHTML = '<div class="kb-modal-backdrop"><div class="kb-modal" role="dialog" aria-modal="true" aria-label="Factory"><div class="kb-modal-body"><p id="factory-message" role="status">Loading Factory…</p><button class="kb-btn" data-action="close">Close</button></div></div></div>';
    document.body.appendChild(host);
    document.addEventListener('keydown', onKey);
    host.addEventListener('click', async function(event) {
      var button = event.target.closest('[data-action]');
      if (!button) return;
      var action = button.dataset.action;
      if (action === 'close') { close(); return; }
      button.disabled = true;
      try {
        if (action === 'research') { message('Research running. You can close this panel and check status later.'); await request('/research', 'POST'); }
        else if (action === 'admit') await request('/admissions', 'POST', { ideaId: button.dataset.id });
        else if (['approve', 'discard', 'restore', 'regrade'].includes(action)) await request('/ideas/' + encodeURIComponent(button.dataset.id) + '/decision', 'POST', { action: action });
        else if (action !== 'refresh') await request('/controls', 'POST', {
          action: action.replace('feature-', ''), featureId: action.startsWith('feature-') ? button.dataset.id : undefined,
        });
        if (current === instance) await reload();
      } catch (error) { if (current === instance) message(error.message, true); button.disabled = false; }
    });
    host.querySelector('button').focus();
    try { await reload(); if (current === instance) host.querySelector('button')?.focus(); }
    catch (error) { if (current === instance) message(error.message, true); }
  };
})();
