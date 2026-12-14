export function executionRecoveryHint(output) {
  const text = String(output || '');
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
