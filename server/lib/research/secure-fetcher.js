import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { validateExternalUrl } from '../url-validate.js';

const DEFAULT_ALLOWED_MIME = ['text/', 'application/json', 'application/xml', 'application/rss+xml', 'application/atom+xml'];
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export function isPublicAddress(address) {
  const version = net.isIP(address);
  if (!version) return false;
  if (version === 4) {
    const [a, b] = address.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }
  const normalized = address.toLowerCase().split('%')[0];
  if (normalized === '::' || normalized === '::1') return false;
  if (normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) return false;
  if (normalized.startsWith('::ffff:')) return isPublicAddress(normalized.slice(7));
  return true;
}

export async function resolvePublicAddress(hostname, { lookup = dns.lookup } = {}) {
  const records = await lookup(hostname, { all: true, verbatim: true });
  if (!records.length || records.some(record => !isPublicAddress(record.address))) {
    throw new Error('URL resolves to a private or unavailable network address');
  }
  return records[0];
}

function requestOnce(url, { signal, timeoutMs, maxBytes, allowedMime, headers, lookup = dns.lookup }) {
  return new Promise(async (resolve, reject) => {
    let settled = false;
    let request;
    try {
      const parsed = new URL(validateExternalUrl(url));
      const pinned = await resolvePublicAddress(parsed.hostname, { lookup });
      const transport = parsed.protocol === 'https:' ? https : http;
      request = transport.request(parsed, {
        method: 'GET',
        headers: {
          'User-Agent': 'FaunaResearch/2.0',
          'Accept': 'text/html,application/json,application/xml,application/rss+xml,application/atom+xml,text/plain;q=0.9,*/*;q=0.1',
          'Accept-Encoding': 'identity',
          ...headers,
        },
        lookup: (_hostname, options, callback) => options.all
          ? callback(null, [pinned]) : callback(null, pinned.address, pinned.family),
        servername: parsed.hostname,
      }, response => {
        const status = response.statusCode || 0;
        if (REDIRECTS.has(status)) {
          response.resume();
          resolve({ status, headers: response.headers, redirect: new URL(response.headers.location || '', parsed).href });
          return;
        }
        const contentType = String(response.headers['content-type'] || '').toLowerCase();
        if (!allowedMime.some(value => contentType.startsWith(value))) {
          response.resume();
          reject(new Error(`Unsupported content type: ${contentType || 'unknown'}`));
          return;
        }
        const chunks = [];
        let bytes = 0;
        response.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            request.destroy(new Error(`Response exceeds ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => resolve({
          status,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          finalUrl: parsed.href,
          bytes,
        }));
      });
      request.setTimeout(timeoutMs, () => request.destroy(new Error(`Fetch timed out after ${timeoutMs}ms`)));
      request.on('error', reject);
      const abort = () => request.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Fetch cancelled'));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      request.on('close', () => signal?.removeEventListener?.('abort', abort));
      request.end();
    } catch (error) {
      if (!settled) reject(error);
    }
  });
}

export async function secureFetch(rawUrl, {
  signal = null,
  timeoutMs = 12_000,
  maxBytes = 1_000_000,
  maxRedirects = 5,
  allowedMime = DEFAULT_ALLOWED_MIME,
  allowedDomains = null,
  headers = {},
  lookup = dns.lookup,
} = {}) {
  let current = validateExternalUrl(rawUrl);
  const visited = [];
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const hostname = new URL(current).hostname.toLowerCase();
    if (Array.isArray(allowedDomains) && allowedDomains.length && !allowedDomains.some(domain => hostname === domain || hostname.endsWith(`.${domain}`))) {
      throw new Error(`Domain is not allowed: ${hostname}`);
    }
    const result = await requestOnce(current, { signal, timeoutMs, maxBytes, allowedMime, headers, lookup });
    visited.push(current);
    if (!result.redirect) return { ...result, requestedUrl: rawUrl, redirects: visited.slice(0, -1) };
    if (hop === maxRedirects) throw new Error(`Too many redirects (>${maxRedirects})`);
    current = validateExternalUrl(result.redirect);
  }
  throw new Error('Fetch failed');
}
