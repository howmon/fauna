function httpUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function httpUrls(text) {
  return (text.replace(/\\\//g, '/').match(/https?:\/\/[^\s<>"'\\)\]}]+/g) || [])
    .map(value => httpUrl(value.replace(/[.,;!?]+$/, ''))).filter(Boolean);
}

export function browserWebEvidence(args, result) {
  if (args.action !== 'extract' || result?.ok !== true || typeof result.text !== 'string') return null;
  const url = httpUrl(result.url);
  const content = result.text.split('\n\n### Page links')[0].trim();
  if (!url || !content) return null;
  return { url, urls: [...new Set([url, ...httpUrls(result.text)])], capturedAt: new Date().toISOString() };
}

export function unverifiedWebReply(answer, evidence, requiredHost) {
  const relevant = requiredHost ? evidence.filter(item => {
    const host = new URL(item.url).hostname;
    return host === requiredHost || host.endsWith('.' + requiredHost);
  }) : evidence;
  if (!relevant.length) return requiredHost
    ? `No readable live page from ${requiredHost} was retrieved.`
    : 'No readable live web page was retrieved.';
  const links = httpUrls(answer);
  if (!links.length) return 'The reply did not cite a retrieved source URL.';
  if (links.some(url => /(?:sample[_-]|placeholder|example\.com)/i.test(url))) {
    return 'The reply contained sample or placeholder links instead of verified links.';
  }
  const observed = new Set(evidence.flatMap(item => item.urls));
  if (links.some(url => !observed.has(url))) return 'The reply included URLs that were not observed in the browser results.';
  if (!links.some(url => relevant.some(item => item.urls.includes(url)))) return 'The reply did not cite the requested source.';
  return null;
}
