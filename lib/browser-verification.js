const UI_TEXT = /\b(?:ui|ux|frontend|front-end|web\s*app|website|web\s*page|dashboard|sidebar|modal|carousel|kanban|renderer|html|css|jsx|tsx|svelte|storybook|button|dropdown|dialog|layout|navigation|form)\b/i;
const NEGATED_UI = new RegExp(
  String.raw`\b(?:non[- ]|(?:no|without|not|(?:do\s+not|don't|never)\s+(?:modify|change|build|create|add|implement|touch))\s+(?:(?:a|an|the|any|new|existing)\s+)*)`
  + UI_TEXT.source, 'gi',
);

export function isUiChange(text = '', files = []) {
  const documentationOnly = /\b(?:documentation|readme|docs)\b/i.test(text)
    && !/\b(?:implement|refactor|frontend|front-end)\b/i.test(text);
  return (!documentationOnly && UI_TEXT.test(String(text).replace(NEGATED_UI, ''))) || files.some(file => {
    const name = typeof file === 'string' ? file : file?.path || '';
    if (/\.(?:md|txt|rst|adoc|test\.[cm]?[jt]s|spec\.[cm]?[jt]s)$/i.test(name)) return false;
    return /\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte|blade\.php)$/i.test(name)
      || /(?:^|[/\\])(?:public|renderer|components|pages|views)[/\\].*\.[cm]?[jt]s$/i.test(name);
  });
}

// Only the native journey executor can produce this evidence. Screenshots,
// arbitrary evaluate results, and the model's completion prose are not checks.
export function passedBrowserVerification(result, { allowDisplay = false } = {}) {
  const display = result?.mode === 'display';
  if (display && (!allowDisplay || !result.tabId || result.startUrl !== result.url
    || !result.steps?.length || result.steps.length !== result.checks?.length
    || !result.steps.every(step => step.action === 'assert')
    || !result.checks.every(check => check.matched === 1 && check.visible === true
      && ['text', 'value'].includes(check.property) && typeof check.expected === 'string' && check.expected.trim()))) return false;
  return result?.ok === true && result?.kind === 'browser-journey'
    && result?.source === 'internal' && typeof result.url === 'string'
    && /^(?:https?:\/\/|file:\/\/)/i.test(result.url)
    && result.navigated === true && result.consoleChecked === true
    && Array.isArray(result.consoleErrors) && result.consoleErrors.length === 0
    && Array.isArray(result.steps) && (display || result.steps.some(s => s.ok === true && (/^(?:click|type)$/.test(s.action)
      || (s.action === 'select' && s.selector)
      || (s.action === 'wait-for-drop' && s.file?.size > 0 && Number.isFinite(s.file.modified)))))
    && result.steps.every(s => s.ok === true)
    && Array.isArray(result.checks) && result.checks.length > 0
    && result.checks.every(c => c.ok === true && c.selector
      && /^(?:count|text|value|visible|style|attribute|rect)$/.test(c.property)
      && Object.hasOwn(c, 'actual') && Object.hasOwn(c, 'expected')
      && (/^(?:style|attribute)$/.test(c.property) ? typeof c.expected === 'string'
        && /^(?:--)?[a-zA-Z_][\w:-]*$/.test(c.name || '') && c.actual === c.expected
        : c.property === 'rect' ? /^(?:width|height|x|y|top|right|bottom|left)$/.test(c.name || '')
          && Number.isFinite(c.actual) && Number.isFinite(c.expected) && Math.abs(c.actual - c.expected) <= 0.5
          : c.actual === c.expected));
}
