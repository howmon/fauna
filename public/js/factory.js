(function() {
  'use strict';
  var current = null;
  var previousFocus = null;
  var pendingInlineOptions = null;
  var suggestionLabels = {
    goals: 'Project goals', exclusions: 'Excluded work', baseBranch: 'Base branch',
    setupCommand: 'Setup command', verifyCommand: 'Required check command',
    devCommand: 'Preview command', devPort: 'Preview port',
  };
  function esc(value) {
    return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  async function request(path, method, body, signal) {
    var response = await fetch('/api/projects/' + encodeURIComponent(current.projectId) + '/factory' + path, {
      method: method || 'GET', headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(signal ? { signal: signal } : {}),
    });
    var result = await response.json();
    if (!response.ok) {
      var error = new Error(result.error || ('HTTP ' + response.status));
      error.revision = result.revision;
      throw error;
    }
    return result;
  }
  function message(text, error) {
    var el = document.getElementById('factory-message') || current?.host?.querySelector?.('#factory-message');
    if (el) {
      el.textContent = text;
      el.setAttribute('role', error ? 'alert' : 'status');
      if (error) el.scrollIntoView({ block: 'nearest' });
    }
  }
  function close() {
    var instance = current;
    instance?.suggestionController?.abort();
    if (instance?.eventSource) { try { instance.eventSource.close(); } catch (_) {} }
    if (instance?.eventTimer) clearTimeout(instance.eventTimer);
    if (instance?.reconnectTimer) clearTimeout(instance.reconnectTimer);
    if (instance?.clickHandler) instance.host?.removeEventListener?.('click', instance.clickHandler);
    if (instance?.inline) {
      if (instance.host) instance.host.innerHTML = '';
      instance.host?.classList?.remove('factory-inline-host');
    } else {
      instance?.host?.remove();
      document.removeEventListener('keydown', onKey);
    }
    current = null;
    if (!instance?.inline) previousFocus?.focus();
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
  function field(key, label, type, config, wide, readonly) {
    var input = '<input data-setting="' + key + '" type="' + type + '" ' +
      (type === 'checkbox' ? (config[key] ? 'checked' : '') : 'value="' + esc(config[key]) + '"') +
      (readonly ? (type === 'checkbox' ? ' disabled aria-disabled="true"' : ' readonly aria-readonly="true"') : '') + '>';
    return type === 'checkbox' ? '<label class="factory-check">' + input + '<span>' + esc(label) + '</span></label>' :
      '<label class="factory-field' + (wide ? ' factory-wide' : '') + '"><span>' + esc(label) + '</span>' + input + '</label>';
  }
  function modelSelect(key, label, config, models) {
    var ids = Array.from(new Set(models.map(m => m.id).concat(config[key] ? [config[key]] : [])));
    return '<label class="factory-field"><span>' + esc(label) + '</span><select data-setting="' + key + '">' +
      '<option value="">Select a model</option>' +
      ids.map(id => '<option value="' + esc(id) + '"' + (config[key] === id ? ' selected' : '') + '>' + esc(id) + '</option>').join('') +
      '</select></label>';
  }
  function graders(config, models) {
    var ids = Array.from(new Set(models.map(m => m.id).concat(config.gradingModels)));
    return '<fieldset class="factory-graders factory-wide"><legend>Independent graders (select 2–5)</legend>' +
      '<p class="factory-hint">Each selected model grades ideas independently. All selected graders must respond.</p>' +
      '<div class="factory-model-list">' + (ids.length ? ids.map(id =>
        '<label class="factory-check"><input type="checkbox" data-grader value="' + esc(id) + '"' +
        (config.gradingModels.includes(id) ? ' checked' : '') + '><span>' + esc(id) + '</span></label>').join('') :
        '<p class="factory-hint">No models available. Refresh status to try again.</p>') + '</div></fieldset>';
  }
  function textField(key, label, config, command, readonly) {
    return '<label class="factory-field factory-wide"><span>' + esc(label) + '</span>' +
      '<textarea data-setting="' + key + '"' + (command ? ' class="factory-command" spellcheck="false"' : '') +
      (readonly ? ' readonly aria-readonly="true"' : '') +
      ' rows="' + (command ? '2' : '3') + '">' + esc(config[key]) + '</textarea></label>';
  }
  function frequency(key, label, config) {
    var options = [{ hours: 168, label: '1/week' }].concat(Array.from({ length: 24 }, function(_, index) {
      return { hours: 24 / (index + 1), label: (index + 1) + '/day' };
    }));
    if (!options.some(option => option.hours === config[key])) {
      options.unshift({ hours: config[key], label: Number((24 / config[key]).toPrecision(4)) + '/day (current)' });
    }
    return '<label class="factory-field"><span>' + esc(label) + '</span><select data-setting="' + key + '" data-number>' +
      options.map(option => '<option value="' + option.hours + '"' + (option.hours === config[key] ? ' selected' : '') + '>' +
        esc(option.label) + '</option>').join('') + '</select></label>';
  }
  function settingsValues(host) {
    var config = {};
    host.querySelectorAll('[data-setting]').forEach(function(input) {
      config[input.dataset.setting] = input.type === 'checkbox' ? input.checked :
        input.type === 'number' || input.dataset.number !== undefined ? Number(input.value) : input.value;
    });
    config.gradingModels = Array.from(host.querySelectorAll('[data-grader]:checked')).map(input => input.value);
    return config;
  }
  async function suggestSettings(host, instance, button) {
    var model = host.querySelector('#factory-setup-model').value;
    if (!model) throw new Error('Select a setup model.');
    var form = host.querySelector('form');
    var panel = host.querySelector('#factory-suggestions');
    var save = host.querySelector('[form="factory-settings"]');
    var controller = new AbortController();
    instance.suggestionController?.abort();
    instance.suggestionController = controller;
    instance.suggestions = null;
    button.disabled = true;
    save.disabled = true;
    panel.hidden = false;
    panel.innerHTML = '<p role="status">Reading project files and drafting settings...</p>';
    var values = settingsValues(host);
    var config = Object.fromEntries(['sourceId'].concat(Object.keys(suggestionLabels)).map(key => [key, values[key]]));
    try {
      var result = await request('/suggestions', 'POST', { model: model, config: config, revision: instance.data.revision }, controller.signal);
      if (current !== instance || controller.signal.aborted || host.querySelector('form') !== form) return;
      instance.data.revision = result.revision;
      var before = {};
      var rows = Object.entries(result.suggestions).map(function(entry) {
        var key = entry[0], value = entry[1];
        if (!Object.hasOwn(suggestionLabels, key)) throw new Error('Unsupported suggested setting: ' + key);
        var field = host.querySelector('[data-setting="' + key + '"]');
        before[key] = field.value;
        return '<div class="factory-suggestion"><label class="factory-check"><input type="checkbox" aria-describedby="factory-current-' + key + ' factory-suggested-' + key + '" data-suggestion="' + key + '"' +
          (!field.value.trim() ? ' checked' : '') + '><span>' + esc(suggestionLabels[key]) + '</span></label>' +
          '<p class="factory-hint" id="factory-current-' + key + '">Current: ' + esc(field.value || '(empty)') +
          '</p><pre id="factory-suggested-' + key + '">Suggested: ' + esc(value) + '</pre></div>';
      }).join('');
      instance.suggestions = { values: result.suggestions, before: before };
      panel.innerHTML = '<h3>Review agent suggestions</h3>' +
        '<p class="factory-hint">Suggested by ' + esc(result.model) + '. AI-generated settings can be incorrect. Review every selected value before applying.</p>' +
        '<p>' + esc(result.rationale) + '</p><p class="factory-hint">Sources: ' + result.sources.map(esc).join(', ') + '</p>' +
        '<div class="factory-suggestion-list">' + rows + '</div><div class="factory-actions">' +
        '<button class="kb-btn" type="button" data-action="apply-suggestions">Apply selected suggestions</button>' +
        '<button class="kb-btn" type="button" data-action="dismiss-suggestions">Discard suggestions</button></div>';
      panel.scrollIntoView({ block: 'nearest' });
      host.querySelector('[data-suggestion]').focus();
    } catch (error) {
      if (current === instance && !controller.signal.aborted && host.querySelector('form') === form) {
        panel.hidden = true;
        if (Number.isInteger(error.revision)) instance.data.revision = error.revision;
        throw error;
      }
    } finally {
      if (instance.suggestionController === controller) instance.suggestionController = null;
      if (current === instance && host.querySelector('form') === form) {
        button.disabled = false;
        save.disabled = !!instance.data.busy;
      }
    }
  }
  function applySuggestions(host, instance) {
    var draft = instance.suggestions;
    if (!draft) throw new Error('Request suggestions before applying them.');
    var changes = Array.from(host.querySelectorAll('[data-suggestion]:checked')).map(function(checkbox) {
      var key = checkbox.dataset.suggestion;
      var field = host.querySelector('[data-setting="' + key + '"]');
      if (field.value !== draft.before[key]) throw new Error(suggestionLabels[key] + ' changed after review. Unselect that suggestion or request a new draft.');
      return { field: field, value: draft.values[key] };
    });
    if (!changes.length) throw new Error('Select at least one suggestion to apply.');
    changes.forEach(change => { change.field.value = String(change.value); });
    instance.suggestions = null;
    host.querySelector('#factory-suggestions').hidden = true;
    message('Suggestions applied to the form. Review the settings and permissions, then Save settings to persist them.');
    changes[0].field.focus();
  }
  function downloadLog(instance) {
    var exportedAt = new Date().toISOString();
    var payload = {
      format: 'fauna.factory-log.v1',
      projectId: instance.projectId,
      exportedAt: exportedAt,
      revision: instance.data.revision,
      events: instance.data.events || [],
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var projectId = String(instance.projectId || 'project').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
    var stamp = exportedAt.replace(/[:.]/g, '-').slice(0, 19);
    var link = document.createElement('a');
    link.href = url;
    link.download = 'fauna-factory-' + projectId.slice(0, 60) + '-' + stamp + '.json';
    document.body.appendChild(link);
    link.click();
    setTimeout(function() {
      try { document.body.removeChild(link); } catch (_) {}
      URL.revokeObjectURL(url);
    }, 0);
    message('Factory log downloaded.');
  }
  function render(data) {
    if (!current) return;
    current.suggestionController?.abort();
    current.suggestionController = null;
    current.suggestions = null;
    current.data = data;
    var config = data.config;
    if (typeof _projSpSetFactoryEnabled === 'function') _projSpSetFactoryEnabled(current.projectId, config.enabled);
    var host = current.host;
    var focusAction = host.contains(document.activeElement) ? document.activeElement.dataset.action || 'close' : null;
    host.innerHTML = (current.inline
      ? '<section class="factory-dialog factory-inline" aria-labelledby="factory-title"><div class="factory-inline-head"><h2 id="factory-title">Factory</h2></div>'
      : '<div class="kb-modal-backdrop"><section class="kb-modal factory-dialog" role="dialog" aria-modal="true" aria-labelledby="factory-title">' +
        '<div class="kb-modal-head"><h2 id="factory-title">Factory</h2><button class="kb-btn" data-action="close" aria-label="Close Factory">Close</button></div>') +
      '<div class="kb-modal-body"><p>Research ideas, compare independent model grades, and deliver verified features through Kanban on separate branches.</p>' +
      '<p id="factory-message" role="status">' + esc(data.modelError || (data.busy ? 'A Factory operation is running.' : config.enabled ? (config.paused ? 'Paused' : 'Enabled') : 'Disabled')) + '</p>' +
      '<div class="factory-actions">' +
      '<button class="kb-btn" data-action="refresh">Refresh status</button>' +
      '<button class="kb-btn" data-action="research"' + (!config.enabled || config.paused || data.busy ? ' disabled' : '') + '>Research now</button>' +
      '<button class="kb-btn" data-action="' + (config.paused ? 'resume' : 'pause') + '">' + (config.paused ? 'Resume' : 'Pause') + '</button>' +
      '<button class="kb-btn" data-action="disable">Disable</button></div>' +
      '<dl class="factory-overview"><div><dt>Next research</dt><dd>' +
      esc(data.nextResearchAt ? new Date(data.nextResearchAt).toLocaleString() : 'When enabled') +
      '</dd></div><div><dt>Next feature start</dt><dd>' +
      esc(data.nextAdmissionAt ? new Date(data.nextAdmissionAt).toLocaleString() : 'Next eligible idea') +
      '</dd></div><div><dt>Reserved/used tokens today</dt><dd>' +
      esc(data.usage.tokens) + ' / ' + esc(config.dailyTokens) + ' · ' + esc(Math.max(0, config.dailyTokens - data.usage.tokens)) +
      ' remaining (' + esc(data.usage.day || 'no usage') + ')</dd></div></dl>' +
      '<details class="factory-settings"' + (!config.enabled || current.settings ? ' open' : '') + '><summary>Project settings and permissions</summary>' +
      '<form id="factory-settings">' +
      field('enabled', 'Enable Factory for this project', 'checkbox', config) +
      '<fieldset class="factory-section"><legend>Agent-assisted setup</legend>' +
      '<p class="factory-hint">Generate project scope and operational settings from repository metadata, setup docs, and manifests. You review the result; Factory never runs generated commands or grants permissions during setup.</p>' +
      '<div class="factory-grid"><label class="factory-field"><span>Setup model</span><select id="factory-setup-model">' +
      (data.models || []).map(model => '<option value="' + esc(model.id) + '"' +
        (model.id === config.implementationModel ? ' selected' : '') + '>' + esc(model.id) + '</option>').join('') +
      '</select></label><button class="kb-btn" type="button" data-action="suggest-settings"' +
      (data.busy || !data.models?.length ? ' disabled' : '') + '>Generate setup from repository</button></div>' +
      '<div id="factory-suggestions" class="factory-suggestions" hidden></div></fieldset>' +
      '<fieldset class="factory-section"><legend>Repository</legend><div class="factory-grid">' +
      field('remote', 'GitHub remote', 'text', config, true, true) +
      field('sourceId', 'Project source', 'text', config, false, true) +
      field('baseBranch', 'Default branch', 'text', config, false, true) +
      '</div><p class="factory-hint">' + (data.repositoryDefaults
        ? 'Filled from this project’s GitHub connection. Manage the connection in project settings.'
        : 'Connect this project to GitHub in project settings to fill these values automatically.') + '</p></fieldset>' +
      '<fieldset class="factory-section"><legend>Research and delivery</legend><div class="factory-grid">' +
      frequency('researchHours', 'Research frequency', config) +
      frequency('developmentHours', 'New feature frequency', config) +
      field('maxIdeas', 'Ideas per research run', 'number', config) +
      field('maxQueuedIdeas', 'Maximum queued ideas', 'number', config) +
      '<label class="factory-field factory-wide"><span>Selection</span><select data-setting="selectionMode"><option value="automatic">Automatic</option><option value="approval"' + (config.selectionMode === 'approval' ? ' selected' : '') + '>Require idea approval</option></select></label>' +
      '</div><p class="factory-hint">Starts are spaced evenly, not tied to fixed clock times. Repairs do not consume new-feature starts.</p></fieldset>' +
      '<fieldset class="factory-section"><legend>Models and grading</legend><div class="factory-grid">' +
      modelSelect('implementationModel', 'Implementation model', config, data.models || []) +
      modelSelect('testerModel', 'Separate tester model', config, data.models || []) +
      graders(config, data.models || []) +
      field('selectThreshold', 'Select threshold / 100', 'number', config) +
      field('discardThreshold', 'Discard threshold / 100', 'number', config) +
      '</div></fieldset>' +
      '<fieldset class="factory-section"><legend>Generated project setup</legend>' +
      '<p class="factory-hint">These project-wide values come from repository analysis. Feature-specific acceptance criteria are created during research and grading.</p><div class="factory-grid">' +
      textField('goals', 'Project goals', config, false, true) +
      textField('exclusions', 'Excluded work', config, false, true) +
      textField('verifyCommand', 'Required check command', config, true, true) +
      textField('setupCommand', 'Setup command', config, true, true) +
      textField('devCommand', 'Preview command', config, true, true) +
      field('devPort', 'Preview port', 'number', config, false, true) +
      '</div><p class="factory-hint">Regenerate setup after repository scripts or project scope change. UI testing requires a preview command that listens on PORT.</p></fieldset>' +
      '<fieldset class="factory-section"><legend>Limits</legend><div class="factory-grid">' +
      field('dailyTokens', 'Daily token cap', 'number', config) +
      field('maxRunMinutes', 'Maximum minutes per run', 'number', config) +
      field('maxRepairCycles', 'Repair cycles before pause', 'number', config) +
      '</div></fieldset>' +
      '<fieldset class="factory-section factory-permissions"><legend>Permissions</legend>' +
      '<p>Enabling Factory authorizes repository scripts, in-app browser testing, and commits and pushes to Factory-owned feature branches. It never pushes the default branch or merges automatically.</p>' +
      field('allowScripts', 'Repository script execution enabled', 'checkbox', config, false, true) +
      field('allowPush', 'Factory-owned branch pushes enabled', 'checkbox', config, false, true) +
      field('browser', 'Independent browser testing enabled', 'checkbox', config, false, true) +
      '<p>One active feature per project. Repairs continue within this slot, independent of the new-feature interval. No default-branch pushes or automatic merges.</p>' +
      '</fieldset></form></details>' +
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
      '<div class="factory-section-heading"><h3>Activity</h3><button class="kb-btn" type="button" data-action="download-log" title="Download complete Factory activity log">' +
      '<i class="ti ti-download" aria-hidden="true"></i> Download log</button></div><ol>' + data.events.slice(-20).reverse().map(e => '<li>' + esc(new Date(e.at).toLocaleString()) +
        ' — ' + esc(e.type) + (e.error ? ': ' + esc(e.error) : '') + '</li>').join('') + '</ol>' +
      '</div><div class="factory-footer"><span>Changes apply when you save.</span>' +
      '<button class="kb-btn primary" type="submit" form="factory-settings"' + (data.busy ? ' disabled' : '') + '>Save settings</button></div></section>' +
      (current.inline ? '' : '</div>');
    var settingsForm = host.querySelector('form');
    settingsForm.addEventListener('submit', async function(event) {
      event.preventDefault();
      var instance = current;
      if (instance.suggestionController) { message('Wait for the agent suggestions before saving.', true); return; }
      var config = settingsValues(host);
      try {
        var saved = await request('', 'PATCH', { config: config, revision: instance.data.revision });
        if (current === instance) {
          if (typeof _projSpSetFactoryEnabled === 'function') _projSpSetFactoryEnabled(instance.projectId, saved.config.enabled);
          await reload();
        }
      } catch (error) {
        if (current === instance) {
          var enabledInput = host.querySelector('[data-setting="enabled"]');
          if (enabledInput) enabledInput.checked = instance.data.config.enabled === true;
          message(error.message, true);
        }
      }
    });
    settingsForm.addEventListener('change', function(event) {
      if (event.target?.dataset?.setting === 'enabled' && event.target.checked) {
        message('Enabling Factory and starting initial research...');
        settingsForm.requestSubmit();
      }
    });
    if (focusAction || document.activeElement === document.body) {
      (host.querySelector('[data-action="' + focusAction + '"]:not(:disabled)') ||
        host.querySelector('[data-action="close"]') || host.querySelector('[data-action="refresh"]'))?.focus();
    }
  }
  async function reload() {
    var instance = current;
    if (!instance) return;
    if (instance.reloadPromise) {
      instance.reloadQueued = true;
      return instance.reloadPromise;
    }
    var operation = request('').then(function(data) {
      if (current === instance && !instance.reloadQueued) render(data);
    });
    instance.reloadPromise = operation.finally(function() {
      instance.reloadPromise = null;
      if (current === instance && instance.reloadQueued) {
        instance.reloadQueued = false;
        return reload();
      }
    });
    return instance.reloadPromise;
  }
  function subscribe(instance) {
    if (!window.EventSource || current !== instance) return;
    var url = window.faunaStreamUrl ? window.faunaStreamUrl('/api/board/stream') : '/api/board/stream';
    var source = new EventSource(url);
    instance.eventSource = source;
    source.onmessage = function(event) {
      if (current !== instance) return;
      try {
        var update = JSON.parse(event.data || '{}');
        if (update.type !== 'factory.updated' || update.projectId !== instance.projectId) return;
        if (Number.isInteger(update.revision) && update.revision <= (instance.data?.revision ?? -1)) return;
        if (instance.eventTimer) clearTimeout(instance.eventTimer);
        instance.eventTimer = setTimeout(async function() {
          instance.eventTimer = null;
          if (current !== instance) return;
          try { await reload(); }
          catch (error) { if (current === instance) message('Live Factory update failed: ' + error.message, true); }
        }, 100);
      } catch (_) {}
    };
    source.onerror = function() {
      source.close();
      if (instance.eventSource === source) instance.eventSource = null;
      if (current !== instance) return;
      instance.reconnectTimer = setTimeout(function() {
        instance.reconnectTimer = null;
        subscribe(instance);
      }, 2500);
    };
  }
  async function mount(projectId, options, inlineHost) {
    if (!projectId) return;
    close();
    var inline = !!inlineHost;
    if (!inline) previousFocus = document.activeElement;
    var host = inlineHost || document.createElement('div');
    if (!inline) host.id = 'factory-host';
    else host.classList?.add('factory-inline-host');
    current = { projectId: projectId, settings: options?.settings === true, host: host, inline: inline };
    var instance = current;
    host.innerHTML = inline
      ? '<section class="factory-dialog factory-inline" aria-label="Factory"><div class="kb-modal-body"><p id="factory-message" role="status">Loading Factory…</p></div></section>'
      : '<div class="kb-modal-backdrop"><div class="kb-modal factory-dialog" role="dialog" aria-modal="true" aria-label="Factory"><div class="kb-modal-body"><p id="factory-message" role="status">Loading Factory…</p><button class="kb-btn" data-action="close">Close</button></div></div></div>';
    if (!inline) {
      document.body.appendChild(host);
      document.addEventListener('keydown', onKey);
    }
    instance.clickHandler = async function(event) {
      var button = event.target.closest('[data-action]');
      if (!button) return;
      var action = button.dataset.action;
      if (action === 'close') { close(); return; }
      if (action === 'dismiss-suggestions') {
        instance.suggestions = null;
        host.querySelector('#factory-suggestions').hidden = true;
        host.querySelector('[data-action="suggest-settings"]').focus();
        return;
      }
      button.disabled = true;
      try {
        if (action === 'download-log') { downloadLog(instance); button.disabled = false; return; }
        if (action === 'suggest-settings') { await suggestSettings(host, instance, button); return; }
        if (action === 'apply-suggestions') { applySuggestions(host, instance); return; }
        if (action === 'research') { message('Research running. You can close this panel and check status later.'); await request('/research', 'POST'); }
        else if (action === 'admit') await request('/admissions', 'POST', { ideaId: button.dataset.id });
        else if (['approve', 'discard', 'restore', 'regrade'].includes(action)) await request('/ideas/' + encodeURIComponent(button.dataset.id) + '/decision', 'POST', { action: action });
        else if (action !== 'refresh') await request('/controls', 'POST', {
          action: action.replace('feature-', ''), featureId: action.startsWith('feature-') ? button.dataset.id : undefined,
        });
        if (current === instance) {
          if (action === 'disable' && typeof _projSpSetFactoryEnabled === 'function') _projSpSetFactoryEnabled(instance.projectId, false);
          await reload();
        }
      } catch (error) { if (current === instance) message(error.message, true); button.disabled = false; }
    };
    host.addEventListener('click', instance.clickHandler);
    subscribe(instance);
    if (!inline) host.querySelector('button')?.focus();
    try {
      await reload();
      if (current === instance && !inline) host.querySelector(instance.settings ? '[data-setting="enabled"]' : 'button')?.focus();
    }
    catch (error) { if (current === instance) message(error.message, true); }
  }
  window.renderFactory = function(projectId, host, options) {
    var pending = pendingInlineOptions?.projectId === projectId ? pendingInlineOptions.options : null;
    pendingInlineOptions = null;
    return mount(projectId, options || pending, host);
  };
  window.unmountFactory = function() {
    if (current?.inline) close();
  };
  window.openFactory = async function(projectId, options) {
    var project = typeof _activeProject === 'function' ? _activeProject() : null;
    if (project?.id === projectId && typeof window.openProjHubInline === 'function' && options?.modal !== true) {
      pendingInlineOptions = { projectId: projectId, options: options };
      window.openProjHubInline('factory');
      return;
    }
    return mount(projectId, options);
  };
})();
