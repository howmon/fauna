// Also recover choices from older saved pauses that only offered "Provide details".
function _decisionQuestions(prompt) {
  var text = prompt.replace(/\*\*([^*]+)\*\*/g, '$1').trim();
  var parts = text.split(/(?:^|\s+)\d+[.)]\s+|\n[ \t]*[-*]\s+/);
  if (parts.length > 1 && parts.slice(1).every(part => !part.includes('?'))) {
    var lead = parts[0].trim();
    if (parts.length < 3 || !/(?:\b(?:choose|choosing|pick|select|which|prefer)\b[^.!?]*[?:]|\b(?:options|alternatives)\s*:)$/i.test(lead)) {
      return { context: '', groups: [{ question: text, choices: [] }] };
    }
    var last = parts.pop().split(/\n\s*\n/);
    parts.push(last.shift());
    return { context: last.join('\n\n'), groups: [{ question: lead, choices: parts.slice(1).map(part => part.trim()) }] };
  }
  var context = parts.length > 1 ? parts.shift().trim() : '';
  var groups = parts.map(function(part) {
    var end = part.indexOf('?');
    if (end >= 0 && part.lastIndexOf('?') !== end) return { question: part.trim(), choices: [] };
    var question = end < 0 ? part.trim() : part.slice(0, end + 1).trim();
    var tail = end >= 0 ? part.slice(end + 1).trim() : '';
    if (/^yes or no[.!]?$/i.test(tail)) return { question, choices: ['Yes', 'No'] };
    if (tail) context += ' ' + tail;
    var stem = question.replace(/[?.]$/, '');
    var alternatives = stem.replace(/^.*(?:[:—]\s+|—)/s, '')
      .replace(/^should\s+.+?\s+(?:be able to|be limited to|include|use|choose|allow|support|have)\s+/i, '')
      .replace(/^(?:should (?:i|we)|do you (?:want|prefer)|would you (?:like|prefer))\s+/i, '');
    if (alternatives === stem && /^(?:who|what|which|where|why|how|should|could|can|do|is|are)\b/i.test(stem)) {
      return { question, choices: [] };
    }
    var choices = alternatives.split(/,?\s+or\s+/i);
    if (choices.length < 2 || (!question.endsWith('?') && !/\b(?:choose|pick|select|tell me|prefer)\b/i.test(stem))
      || choices.some(choice => !choice.trim() || choice.includes('\n'))) return { question, choices: [] };
    return { question, choices };
  });
  return { context: context.trim(), groups };
}

function _decisionPromptModel(action) {
  action = action || {};
  var questions = action.kind === 'model-input' && (!action.options?.length ||
    (action.options.length === 2 && action.options[0]?.id === 'provide-details' && action.options[1]?.id === 'cancel'))
    ? _decisionQuestions(action.prompt || 'Your answer') : null;
  var options = questions ? [] : Array.isArray(action.options) && action.options.length
    ? action.options.slice()
    : [
        {
          id: 'completed',
          label: 'I completed sign-in',
          description: 'Verify authentication once, then continue the current task.',
          recommended: true,
          response: 'I completed the Cowork browser sign-in. Verify authentication once and continue the task.',
        },
        {
          id: 'retry',
          label: 'Retry browser sign-in',
          description: 'Start one new browser login without using device-code authentication.',
          response: 'Retry Cowork authentication once using cowork auth login without the device-code option, then wait for me.',
        },
      ];
  options.sort(function(a, b) { return Number(!!b.recommended) - Number(!!a.recommended); });
  return {
    id: action.id || ('decision-' + Date.now()),
    title: action.title || 'Your input is required',
    prompt: action.prompt || 'Fauna is waiting for you before it can continue.',
    options: options,
    questions,
    allowCustom: !questions && action.allowCustom !== false,
    customLabel: action.customLabel || 'Something else',
    customPlaceholder: action.customPlaceholder || 'Tell Fauna what to do instead…',
  };
}

function _decisionPromptEl(tag, className, text) {
  var element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
}

function _decisionQuestionField(group, index, list) {
  var field = _decisionPromptEl('fieldset', 'decision-question');
  field.appendChild(_decisionPromptEl('legend', 'decision-prompt-option-label', group.question));
  var input = _decisionPromptEl('textarea', 'decision-prompt-custom-input');
  input.placeholder = 'Your answer';
  input.setAttribute('aria-label', group.question);
  input.hidden = group.choices.length > 0;
  input.required = !input.hidden;
  if (group.choices.length) group.choices.concat(['Something else']).forEach(function(choice, i) {
    var label = _decisionPromptEl('label', 'decision-prompt-option');
    var radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'decision-question-' + index;
    radio.required = true;
    radio.value = choice;
    radio.addEventListener('change', function() {
      input.hidden = i !== group.choices.length;
      input.required = !input.hidden;
      if (!input.hidden) input.focus();
    });
    label.appendChild(radio);
    label.appendChild(_decisionPromptEl('span', 'decision-prompt-option-label', choice));
    field.appendChild(label);
  });
  field.appendChild(input);
  list.appendChild(field);
  return function() {
    var answer = input.hidden ? field.querySelector('input:checked')?.value : input.value.trim();
    if (!answer) { input.focus(); return ''; }
    return answer;
  };
}

function hideDecisionPrompt(opts) {
  opts = opts || {};
  var host = document.getElementById('decision-prompt-host');
  var inputWrap = document.getElementById('input-wrap');
  if (host) {
    host.hidden = true;
    host.replaceChildren();
  }
  if (inputWrap) inputWrap.hidden = false;
  if (opts.focus) {
    var input = document.getElementById('msg-input');
    if (input) input.focus();
  }
}

function renderDecisionPrompt(action, conv) {
  var host = document.getElementById('decision-prompt-host');
  var inputWrap = document.getElementById('input-wrap');
  if (!host || !inputWrap || !conv) return;

  var current = host.firstElementChild;
  var actionKey = JSON.stringify(action);
  if (current && current._decisionConversation === conv && current._decisionKey === actionKey) {
    var button = current.querySelector('button[type="submit"]');
    button.disabled = !!conv._streaming;
    if (!conv._streaming) button.removeAttribute('title');
    return;
  }
  var decision = _decisionPromptModel(action);
  var titleId = 'decision-prompt-title-' + String(decision.id).replace(/[^a-z0-9_-]/gi, '');
  var form = _decisionPromptEl('form', 'decision-prompt');
  form._decisionConversation = conv;
  form._decisionKey = actionKey;
  form.setAttribute('aria-labelledby', titleId);

  var header = _decisionPromptEl('div', 'decision-prompt-header');
  var heading = _decisionPromptEl('div', 'decision-prompt-title', decision.title);
  heading.id = titleId;
  header.appendChild(heading);
  if (action.kind === 'mcp-auth' && action.serverId) {
    var signIn = _decisionPromptEl('button', 'decision-prompt-button secondary', 'Sign in again');
    signIn.type = 'button';
    signIn.addEventListener('click', async function() {
      signIn.disabled = true;
      try {
        await mcpMgr.signIn(action.serverId);
      } finally {
        signIn.disabled = false;
      }
    });
    header.appendChild(signIn);
  }
  var dismiss = _decisionPromptEl('button', 'decision-prompt-dismiss');
  dismiss.type = 'button';
  dismiss.title = 'Dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss decision prompt');
  dismiss.innerHTML = '<i class="ti ti-x" aria-hidden="true"></i>';
  header.appendChild(dismiss);
  form.appendChild(header);
  form.appendChild(_decisionPromptEl('p', 'decision-prompt-copy', decision.questions
    ? (decision.questions.groups.length > 1 ? 'Answer each question to continue.' : 'Answer to continue.') : decision.prompt));

  var options = _decisionPromptEl('fieldset', 'decision-prompt-options');
  options.setAttribute('aria-label', decision.questions ? decision.title : decision.prompt || decision.title);
  var answers = [];
  if (decision.questions) {
    if (decision.questions.context) options.appendChild(_decisionPromptEl('p', 'decision-prompt-copy', decision.questions.context));
    answers = decision.questions.groups.map((group, index) => _decisionQuestionField(group, index, options));
  }
  var recommended = decision.options.find(function(option) { return option && option.recommended; });
  var selectedId = recommended ? recommended.id : (decision.options[0] && decision.options[0].id);
  var selectedOption = decision.options.find(function(option) { return option && option.id === selectedId; });

  decision.options.forEach(function(option) {
    if (!option || !option.id || !option.label) return;
    var label = _decisionPromptEl('label', 'decision-prompt-option' + (option.recommended ? ' is-recommended' : ''));
    var radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'decision-option';
    radio.value = option.id;
    radio.checked = option.id === selectedId;
    var content = _decisionPromptEl('span', 'decision-prompt-option-content');
    var labelRow = _decisionPromptEl('span', 'decision-prompt-option-label');
    labelRow.appendChild(document.createTextNode(option.label));
    if (option.recommended) labelRow.appendChild(_decisionPromptEl('span', 'decision-prompt-recommended', 'Recommended'));
    content.appendChild(labelRow);
    if (option.description) content.appendChild(_decisionPromptEl('span', 'decision-prompt-option-description', option.description));
    if (option.impact && (option.impact.risk || option.impact.detail || option.impact.consequence)) {
      var impactText = [option.impact.risk ? String(option.impact.risk).toUpperCase() + ' risk' : '', option.impact.detail || option.impact.consequence || ''].filter(Boolean).join(' · ');
      content.appendChild(_decisionPromptEl('span', 'decision-prompt-impact risk-' + (option.impact.risk || 'low'), impactText));
    }
    label.appendChild(radio);
    label.appendChild(content);
    options.appendChild(label);
  });

  var customInput = null;
  if (decision.allowCustom) {
    var customLabel = _decisionPromptEl('label', 'decision-prompt-option decision-prompt-custom-option');
    var customRadio = document.createElement('input');
    customRadio.type = 'radio';
    customRadio.name = 'decision-option';
    customRadio.value = '__custom__';
    customLabel.appendChild(customRadio);
    customLabel.appendChild(_decisionPromptEl('span', 'decision-prompt-option-label', decision.customLabel));
    options.appendChild(customLabel);
    customInput = document.createElement('textarea');
    customInput.className = 'decision-prompt-custom-input';
    customInput.rows = 2;
    customInput.placeholder = decision.customPlaceholder;
    customInput.setAttribute('aria-label', decision.customPlaceholder);
    customInput.hidden = !(selectedOption && selectedOption.custom);
    options.appendChild(customInput);
    customRadio.addEventListener('change', function() {
      customInput.hidden = false;
      customInput.focus();
      requestAnimationFrame(function() {
        customInput.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        var stickyFooter = form.querySelector('.decision-prompt-footer');
        if (!stickyFooter) return;
        var inputBox = customInput.getBoundingClientRect();
        var footerBox = stickyFooter.getBoundingClientRect();
        var overlap = inputBox.bottom - footerBox.top;
        if (overlap >= 0) form.scrollTop += overlap + 8;
      });
    });
    customInput.addEventListener('focus', function() { customRadio.checked = true; });
  }
  form.appendChild(options);

  var footer = _decisionPromptEl('div', 'decision-prompt-footer');
  footer.appendChild(_decisionPromptEl('span', 'decision-prompt-hint', 'Paused for your response'));
  var actions = _decisionPromptEl('div', 'decision-prompt-actions');
  var cancel = _decisionPromptEl('button', 'decision-prompt-button secondary', 'Cancel');
  cancel.type = 'button';
  var submit = _decisionPromptEl('button', 'decision-prompt-button primary', 'Submit');
  submit.type = 'submit';
  submit.disabled = !!conv._streaming;
  if (conv._streaming) submit.title = 'Available when Fauna finishes its response';
  actions.appendChild(cancel);
  actions.appendChild(submit);
  footer.appendChild(actions);
  form.appendChild(footer);

  function dismissPrompt() {
    conv._decisionPromptDismissed = true;
    hideDecisionPrompt({ focus: true });
    if (typeof saveConversations === 'function') saveConversations();
  }
  dismiss.addEventListener('click', dismissPrompt);
  cancel.addEventListener('click', dismissPrompt);
  form.addEventListener('keydown', function(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      dismissPrompt();
    }
  });
  form.addEventListener('change', function(event) {
    if (event.target && event.target.name === 'decision-option' && customInput) {
      var option = decision.options.find(function(item) { return item.id === event.target.value; });
      customInput.hidden = event.target.value !== '__custom__' && !(option && option.custom);
      if (!customInput.hidden) customInput.focus();
    }
  });
  form.addEventListener('submit', function(event) {
    event.preventDefault();
    var selected = form.querySelector('input[name="decision-option"]:checked');
    if (!selected && !answers.length) return;
    var response = '';
    var option = decision.options.find(function(item) { return item.id === selected.value; });
    if (answers.length) {
      var replies = answers.map(read => read());
      if (replies.some(reply => !reply)) return;
      response = replies.length === 1 ? replies[0] : replies.map((answer, i) => (i + 1) + '. ' + answer).join('\n');
    } else if (selected.value === '__custom__' || (option && option.custom)) {
      response = customInput ? customInput.value.trim() : '';
      if (!response) {
        if (customInput) customInput.focus();
        return;
      }
    } else {
      response = option && (option.response || option.label);
    }
    if (!response) return;
    delete conv._decisionPromptDismissed;
    hideDecisionPrompt();
    var input = document.getElementById('msg-input');
    if (!input) return;
    if (action.kind === 'model-selection' && option && option.modelPolicy && option.modelPolicy.model) {
      conv._pendingModelPolicy = option.modelPolicy;
      if (typeof onModelChange === 'function') onModelChange(option.modelPolicy.model);
    }
    input.value = response;
    if (typeof resizeTextarea === 'function') resizeTextarea(input);
    if (typeof sendMessage === 'function') sendMessage();
  });

  host.replaceChildren(form);
  host.hidden = false;
  inputWrap.hidden = true;
  var checked = form.querySelector(answers.length ? '.decision-question input, .decision-question textarea' : 'input[name="decision-option"]:checked');
  if (checked) checked.focus();
}

function syncDecisionPromptForCurrentConversation() {
  var conv = typeof getConv === 'function' ? getConv(state.currentId) : null;
  if (conv && conv._waitingForUserAction && !conv._decisionPromptDismissed) renderDecisionPrompt(conv._waitingForUserAction, conv);
  else hideDecisionPrompt();
}