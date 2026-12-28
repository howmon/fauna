export function missingReadPath(stderr) {
  const match = /^(?:head|tail|cat|sed): (?:cannot open |cannot read |can't read )?['"]?([\w./-]+)['"]?(?: for reading)?: No such file or directory\s*$/m.exec(stderr || '');
  return match?.[1];
}

export function browserFailureDetail(action, result) {
  if (!result) return null;
  if (action === 'eval' || action === 'evaluate') {
    const legacy = result.ok !== false && result.kind !== 'evaluation';
    if (result.code === 'no_return' || (legacy && /^(?:undefined|\(undefined\))$/.test(result.result))) {
      return { code: 'no_return', summary: 'Evaluation returned no value. Inspect the current state with snapshot.' };
    }
    if (result.code === 'missing_js') return { code: 'missing_js', summary: 'Evaluation requires the js field.' };
    if (result.code === 'no_page') return { code: 'no_page', summary: 'No page loaded. Navigate before evaluating.' };
    if (result.code === 'evaluation_timeout') return { code: result.code, summary: 'Evaluation timed out. Inspect the page before retrying.' };
    if (result.code === 'evaluation_exception' || result.code === 'evaluation_failed' || (legacy && /^ERROR:/.test(result.result))) {
      const name = /^(?:Type|Syntax|Reference|Range|Eval|URI)Error$/.test(result.exception) ? result.exception : 'JavaScript error';
      return { code: 'evaluation_failed', summary: `${name} during evaluation. Inspect the page with snapshot.` };
    }
  }
  if (action !== 'verify' || result.ok !== false) return null;
  if (result.code === 'journey_failed' || result.code === 'console_errors') {
    if (/\b(?:cancelled|canceled|target changed|permission denied|sign.in required|authentication required)\b/i.test(result.error || '')) return null;
    const errors = Array.isArray(result.consoleErrors) ? result.consoleErrors.length : 0;
    const failure = result.code === 'console_errors' ? 'Browser verification reported console errors.'
      : 'Browser journey failed' + (result.checks?.length === 0 ? ' before any assertion was recorded.' : '.');
    return { code: result.code, summary: failure + (errors ? ` Inspect the ${errors} recorded console error(s) and the failing step.` : ' Inspect the failing step and current page state.') };
  }
  if (result.code === 'target_unavailable') {
    return { code: result.code, summary: 'Interaction target unavailable. Check the current selector, visibility and enabled state.' };
  }
  if (result.code !== 'dom_mismatch') return null;
  const check = Array.isArray(result.checks) && result.checks.find(item => item?.ok === false);
  if (check?.matched === 0) return { code: result.code, summary: 'No matching element. Inspect current controls before retrying.' };
  if (check?.property === 'rect' && /^(?:x|y|top|left|right|bottom|width|height)$/.test(check.name)
    && Number.isFinite(check.actual) && Number.isFinite(check.expected)) {
    return { code: result.code, summary: `Layout mismatch: ${check.name} was ${check.actual}px, expected ${check.expected}px. Measure the element and its peers before editing.` };
  }
  return { code: result.code, summary: 'DOM mismatch. Compare the observed state with the required outcome before retrying.' };
}

export function executionRecoveryHint(output) {
  const text = String(output || '');
  if (/Attempt to read property ["'][^"']+["'] on null/i.test(text)) {
    return 'Inspect where the missing object comes from. A standalone PHP probe may lack request or authenticated user context. Use source contracts or a focused test with an authorized fixture instead. Do not bypass access checks or assume this proves a live defect.';
  }
  if (/\b(?:401|unauthorized|authentication failed|token expired|expired token)\b/i.test(text)) {
    return 'Authentication failed. Inspect the repository/provider authentication method and use its authorized credential-refresh path. Never invent credentials, log secrets, or bypass a user sign-in/consent gate.';
  }
  if (/\b(?:description|body)\b[\s\S]{0,150}(?:too long|exceed|maximum|limit)|(?:4000|4,000)[ -]character/i.test(text)) {
    return 'The provider rejected the request size. Read its limit, preserve existing metadata and required sections, shorten the update, then read back the saved result. Do not retry the unchanged payload.';
  }
  if (/ECONNREFUSED|ERR_CONNECTION_REFUSED|EADDRINUSE|ENOTFOUND/i.test(text)) {
    return 'Inspect the owned server process, readiness and actual bind address/port. Check localhost versus loopback address resolution before changing application code. Do not interrupt an unrelated service.';
  }
  if (/MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|command not found|No module named/i.test(text)) {
    return 'Check the working directory, installed tools and dependency manifest first. Restore a required dependency only through the permitted repository workflow; do not install unrelated packages or change the requested architecture.';
  }
  if (/assertion|expected[\s\S]{0,120}(?:received|actual)|test(?:s| suite)? failed/i.test(text)) {
    return 'Inspect the failed assertion and verify that the fixture loads the actual changed code, providers and theme/styles. Correct the implementation or invalid fixture, then rerun the relevant checks. Do not weaken the assertion to obtain a pass.';
  }
  return null;
}
