// Custom MCP server bridge.
//
// Owns:
//   - persisted list of user-configured MCP servers (HTTP or stdio)
//   - HttpMcpClient instances + spawned stdio child processes
//   - the FaunaMCP relay auto-detect poll (probes localhost:3341 every 10s)
//   - bundled fallback browser-server child (spawned when FaunaMCP relay missing)
//
// External surface:
//   register(app)    — mounts /api/custom-mcp-servers* and /api/faunamcp/status
//   startAutoDetect() / cleanup()
//   getRelayState()  — { connected, connectedAt } (read by ext bridge)
//   getTools()       — flat list of OpenAI-shaped tool defs from running HTTP servers
//   callTool(name, args)
//
// Dependencies injected so we don't reach back into server.js:
//   - faunaConfigDir
//   - extBridge (broadcastStatus, setRelayBrowsers)
//   - getFigmaConnected — for /api/faunamcp/status's figmaRelayAvailable
//   - bundledBrowserServerPath, findNodeBinary — for the fallback browser server
import fs from 'fs';
import path from 'path';
import http from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { exec as _exec, spawn } from 'child_process';
import { findNodeBinary } from '../lib/find-node-binary.js';
import {
  listCredentials,
  createCredential,
  updateCredential,
  resolveCredential,
} from '../../credentials-store.js';

function providerToolNames(tools) {
  const names = new Map();
  for (const { name } of tools) {
    if (typeof name !== 'string' || !name) throw new Error('MCP server returned an unnamed tool');
    if (/^[a-zA-Z0-9_-]{1,64}$/.test(name)) names.set(name, name);
  }
  const reserved = new Set(names.keys());
  for (const { name } of tools) {
    if (names.has(name)) continue;
    const prefix = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 43);
    const digest = createHash('sha256').update(name).digest('hex').slice(0, 16);
    const alias = `mcp_${prefix}_${digest}`;
    if (reserved.has(alias)) throw new Error(`Conflicting MCP tool alias: ${alias}`);
    names.set(name, alias);
    reserved.add(alias);
  }
  return names;
}

class HttpMcpClient {
  constructor(url, extraHeaders = {}) {
    this.url = url;
    this.extraHeaders = extraHeaders || {};
    this.sessionId = null;
    this.toolsCache = null;
  }

  _headers(sessionId) {
    const base = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    };
    if (sessionId) base['mcp-session-id'] = sessionId;
    return { ...base, ...this.extraHeaders };
  }

  async _parseSSE(response, requestId) {
    if (response.headers.get('content-type')?.includes('application/json')) return response.json();
    if (!response.body) throw new Error('Missing MCP response body');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let data = [];
    const parseEvent = () => {
      const payload = data.join('\n');
      data = [];
      if (!payload) return null;
      const message = JSON.parse(payload);
      return message?.id === requestId && ('result' in message || 'error' in message) ? message : null;
    };
    try {
      while (true) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        let newline;
        while ((newline = buffer.search(/[\r\n]/)) >= 0) {
          if (!done && buffer[newline] === '\r' && newline === buffer.length - 1) break;
          const line = buffer.slice(0, newline);
          const separatorLength = buffer.slice(newline, newline + 2) === '\r\n' ? 2 : 1;
          buffer = buffer.slice(newline + separatorLength);
          if (!line) {
            const message = parseEvent();
            if (message) return message;
          } else if (line.startsWith('data:')) {
            data.push(line.slice(5).replace(/^ /, ''));
          }
        }
        if (done) {
          if (buffer.startsWith('data:')) data.push(buffer.slice(5).replace(/^ /, ''));
          const message = parseEvent();
          if (message) return message;
          throw new Error('No matching JSON-RPC response in MCP event stream');
        }
      }
    } finally {
      try { await reader.cancel(); } finally { reader.releaseLock(); }
    }
  }

  async init({ signal } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(Object.assign(new Error('MCP tool discovery timed out after 15000ms'), { code: 'ETIMEDOUT' }));
    }, 15000);
    timer.unref?.();
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      await this._initialize(requestSignal);
    } catch (error) {
      if (requestSignal.aborted) throw requestSignal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async _initialize(signal) {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'fauna-custom-mcp', version: '1.0' }
      }
    });
    const resp = await fetch(this.url, {
      method: 'POST',
      headers: this._headers(),
      body,
      signal,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => resp.statusText);
      const err = new Error(`Failed to initialize: ${resp.status} ${text}`);
      err.status = resp.status;
      err.wwwAuthenticate = resp.headers.get('www-authenticate') || '';
      err.responseText = text;
      throw err;
    }
    const sid = resp.headers.get('mcp-session-id');
    this.sessionId = sid;

    const init = await this._parseSSE(resp, 1);
    if (init.error) throw new Error(init.error.message || 'Initialize failed');

    const toolsResp = await this._post({
      jsonrpc: '2.0',
      method: 'tools/list',
      params: {},
      id: Date.now()
    }, { signal });
    if (toolsResp.error) throw new Error(toolsResp.error.message);
    const tools = toolsResp.result?.tools || [];
    const names = providerToolNames(tools);
    this.originalNames = new Map([...names].map(([original, alias]) => [alias, original]));
    this.toolsCache = tools.map(t => ({
      type: 'function',
      function: {
        name: names.get(t.name),
        description: t.description || '',
        parameters: t.inputSchema || { type: 'object', properties: {} }
      }
    }));
  }

  async _post(body, { signal } = {}) {
    const resp = await fetch(this.url, {
      method: 'POST',
      headers: this._headers(this.sessionId),
      body: JSON.stringify(body),
      signal,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => resp.statusText);
      const err = new Error(`MCP request failed: ${resp.status} ${text}`);
      err.status = resp.status;
      err.wwwAuthenticate = resp.headers.get('www-authenticate') || '';
      err.responseText = text;
      throw err;
    }
    return this._parseSSE(resp, body.id);
  }

  async getTools({ signal } = {}) {
    signal?.throwIfAborted();
    if (!this.toolsCache) await this.init({ signal });
    return this.toolsCache;
  }

  async callTool(name, args = {}) {
    if (!this.toolsCache) await this.init();
    const r = await this._post({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: this.originalNames.get(name), arguments: args },
      id: Date.now()
    });
    if (r.error) throw new Error(r.error.message);
    const content = r.result?.content || [];
    return content.map(c => c.text || JSON.stringify(c)).join('\n');
  }

  reset() {
    this.sessionId = null;
    this.toolsCache = null;
  }
}

export function createCustomMcpBridge({
  faunaConfigDir,
  extBridge,
  getFigmaConnected = () => false,
  bundledBrowserServerPath = null,
}) {
  const CUSTOM_MCP_FILE = path.join(faunaConfigDir, 'custom-mcp-servers.json');
  const customMcpClients = new Map();   // serverId → HttpMcpClient
  const customMcpProcesses = new Map(); // serverId → { process, logs }
  const pendingOAuth = new Map();

  let autoDetectPollTimer = null;
  let faunaMcpBrowserConnected = false;
  let faunaMcpConnectedAt = null;
  let bundledBrowserServerProc = null;

  function _normalizeServerRecord(server) {
    const s = { ...(server || {}) };
    if (typeof s.running !== 'boolean') s.running = false;
    if (typeof s.enabled !== 'boolean') s.enabled = true;

    if (!s.lifecycle || typeof s.lifecycle !== 'object') s.lifecycle = {};
    if (!s.lifecycle.configuredAt) s.lifecycle.configuredAt = new Date().toISOString();

    if (!s.auth || typeof s.auth !== 'object') s.auth = {};
    if (!s.auth.credentialId && s.oauthCredentialId) s.auth.credentialId = s.oauthCredentialId;
    if (typeof s.auth.authorized !== 'boolean') s.auth.authorized = false;

    return s;
  }

  function _oauthCredentialName(serverId) {
    return `mcp-oauth-${serverId}`;
  }

  function _findCredentialIdByName(name) {
    try {
      const found = listCredentials().find(c => c.name === name);
      return found ? found.id : null;
    } catch (_) {
      return null;
    }
  }

  function _getServerToken(server) {
    const credId = server?.auth?.credentialId || server?.oauthCredentialId;
    if (!credId) return '';
    try {
      const resolved = resolveCredential(credId);
      return String(
        resolved?.data?.accessToken ||
        resolved?.data?.token ||
        ''
      ).trim();
    } catch (_) {
      return '';
    }
  }

  function _oauthStatus(server) {
    const hasTemplateToken = typeof server?.authHeader === 'string' && /\{\{\s*token\s*\}\}/i.test(server.authHeader);
    const hasStaticHeader = typeof server?.authHeader === 'string' && !hasTemplateToken
      && !!server.authHeader.trim().replace(/^authorization\s*:\s*/i, '').trim();
    const requiresAuth = !!(server?.lifecycle?.authDiscovery?.authorizationEndpoint || server?.lifecycle?.state === 'needs_auth' || server?.oauthAuthUrl || hasTemplateToken || server?.auth?.credentialId || server?.oauthCredentialId);
    const token = _getServerToken(server);
    return {
      requiresAuth,
      authorized: requiresAuth ? server?.lifecycle?.state !== 'needs_auth' && (!!token || hasStaticHeader) : true,
      hasCredential: !!token,
    };
  }

  function _resolveHttpServerDefinition(server) {
    if (!server.enabled) throw new Error('Server is disabled');

    const token = _getServerToken(server);
    const status = _oauthStatus(server);
    const headers = {};

    if (server.authHeader) {
      let value = String(server.authHeader).trim();
      if (/\{\{\s*token\s*\}\}/i.test(value)) {
        if (!token) throw new Error('Authentication required: sign in first to provide token');
        value = value.replace(/\{\{\s*token\s*\}\}/ig, token);
      }
      if (/^authorization\s*:/i.test(value)) {
        value = value.replace(/^authorization\s*:\s*/i, '');
      }
      if (value) headers.Authorization = value;
    } else if (token) {
      headers.Authorization = 'Bearer ' + token;
    }

    if (status.requiresAuth && !status.authorized && !headers.Authorization) {
      throw new Error('Authentication required: no OAuth token configured');
    }

    return { url: server.url, headers, authStatus: status };
  }

  function readCustomMcpServers() {
    if (!fs.existsSync(CUSTOM_MCP_FILE)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(CUSTOM_MCP_FILE, 'utf8'));
      const list = Array.isArray(raw) ? raw : [];
      const normalized = list.map(_normalizeServerRecord);
      if (JSON.stringify(list) !== JSON.stringify(normalized)) writeCustomMcpServers(normalized);
      return normalized;
    } catch (_) {
      return [];
    }
  }

  function writeCustomMcpServers(servers) {
    fs.mkdirSync(path.dirname(CUSTOM_MCP_FILE), { recursive: true });
    fs.writeFileSync(CUSTOM_MCP_FILE, JSON.stringify(servers, null, 2));
  }

  function _isAuthError(err) {
    return err?.status === 401 || /\b401\b|unauthori[sz]ed|authentication required/i.test(String(err?.message || ''));
  }

  async function discoverOAuthMetadata(server, err) {
    const attempted = [];
    const header = String(err?.wwwAuthenticate || '');
    const resourceMatch = header.match(/(?:resource_metadata|authorization_uri|as_uri|issuer)="?([^",\s]+)"?/i);
    const candidates = [];
    let resourceScopes = [];
    if (resourceMatch) candidates.push(resourceMatch[1]);
    try {
      const base = new URL(server.url);
      const origin = base.origin;
      const pathPart = base.pathname === '/' ? '' : base.pathname;
      candidates.push(new URL('/.well-known/oauth-protected-resource' + pathPart, origin).toString());
      candidates.push(new URL('/.well-known/oauth-authorization-server' + pathPart, origin).toString());
      candidates.push(new URL('/.well-known/openid-configuration' + pathPart, origin).toString());
      candidates.push(new URL('/.well-known/oauth-authorization-server', origin).toString());
      candidates.push(new URL('/.well-known/openid-configuration', origin).toString());
    } catch (_) {}

    const fetchMetadata = async (url) => {
      attempted.push(url);
      const resp = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(3000) });
      if (!resp.ok) return null;
      const json = await resp.json();
      const authServers = Array.isArray(json.authorization_servers) ? json.authorization_servers : [];
      return { json, authServers, url };
    };

    for (const url of [...new Set(candidates)]) {
      try {
        const found = await fetchMetadata(url);
        if (!found) continue;
        let { json, authServers } = found;
        const resource = json.resource || null;
        if (Array.isArray(json.scopes_supported)) resourceScopes = json.scopes_supported;
        if (!json.authorization_endpoint && authServers.length) {
          for (const authServer of authServers) {
            try {
              const authBase = new URL(authServer);
              const authOrigin = authBase.origin;
              const authPath = authBase.pathname === '/' ? '' : authBase.pathname;
              const metadataUrls = [
                new URL(authPath + '/.well-known/openid-configuration', authOrigin).toString(),
                new URL('/.well-known/oauth-authorization-server' + authPath, authOrigin).toString(),
                new URL('/.well-known/openid-configuration' + authPath, authOrigin).toString(),
                new URL('/.well-known/oauth-authorization-server', authOrigin).toString(),
              ];
              for (const metadataUrl of [...new Set(metadataUrls)]) {
                try {
                  const nested = await fetchMetadata(metadataUrl);
                  if (nested?.json?.authorization_endpoint) {
                    json = nested.json;
                    break;
                  }
                } catch (_) {
                  // A malformed or unavailable discovery URL must not skip the next standard URL.
                }
              }
              if (json.authorization_endpoint) break;
            } catch (_) {}
          }
        }
        if (json.authorization_endpoint || json.token_endpoint || json.registration_endpoint || json.issuer || authServers.length) {
          return {
            discoveryUrl: url,
            resource,
            issuer: json.issuer || null,
            authorizationEndpoint: json.authorization_endpoint || null,
            tokenEndpoint: json.token_endpoint || null,
            deviceAuthorizationEndpoint: json.device_authorization_endpoint || null,
            registrationEndpoint: json.registration_endpoint || null,
            authorizationServers: authServers,
            scopesSupported: resourceScopes.length ? resourceScopes : (json.scopes_supported || []),
          };
        }
      } catch (_) {}
    }
    return { discoveryUrl: null, attempted, wwwAuthenticate: header || null };
  }

  function _microsoftPublicClientId() {
    return process.env.FAUNA_MCP_MICROSOFT_CLIENT_ID || 'aebc6443-996d-45c2-90f0-388ff96faa56';
  }

  function _authScope(server) {
    const scopes = server?.lifecycle?.authDiscovery?.scopesSupported;
    if (Array.isArray(scopes) && scopes.length) return scopes.join(' ');
    const resource = server?.lifecycle?.authDiscovery?.resource;
    if (resource) return String(resource).replace(/\/$/, '') + '/.default';
    return 'openid profile offline_access';
  }

  function _saveOAuthToken(server, servers, tokenData = {}) {
    const accessToken = String(tokenData.access_token || tokenData.accessToken || '').trim();
    if (!accessToken) throw new Error('OAuth token response did not include an access token');
    const name = _oauthCredentialName(server.id);
    const existingId = server?.auth?.credentialId || server?.oauthCredentialId || _findCredentialIdByName(name);
    let credId = existingId;
    const data = {
      accessToken,
      refreshToken: tokenData.refresh_token || tokenData.refreshToken || undefined,
      clientId: tokenData.client_id || tokenData.clientId || undefined,
      tokenUrl: server?.lifecycle?.authDiscovery?.tokenEndpoint || undefined,
    };

    if (existingId) {
      updateCredential(existingId, { type: 'oauth2', data });
    } else {
      const created = createCredential({ name, type: 'oauth2', data });
      credId = created.id;
    }

    server.auth = {
      ...(server.auth || {}),
      credentialId: credId,
      authorized: true,
      lastResolvedAt: new Date().toISOString(),
    };
    server.lifecycle = { ...(server.lifecycle || {}), state: 'authorized', lastError: null, wwwAuthenticate: null };
    server.oauthCredentialId = credId;
    server.running = false;
    if (customMcpClients.has(server.id)) {
      customMcpClients.get(server.id).reset();
      customMcpClients.delete(server.id);
    }
    writeCustomMcpServers(servers);
    return credId;
  }

  function _writeSse(res, type, data) {
    res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
  }

  async function _runBrowserOAuth(server, res) {
    const discovery = server.lifecycle?.authDiscovery || {};
    if (!discovery.authorizationEndpoint || !discovery.tokenEndpoint || !discovery.registrationEndpoint) {
      throw new Error('This server must support OAuth dynamic client registration for browser sign-in. Configure a token manually if registration is unavailable.');
    }
    for (const endpoint of [discovery.authorizationEndpoint, discovery.tokenEndpoint, discovery.registrationEndpoint]) {
      if (new URL(endpoint).protocol !== 'https:') throw new Error('OAuth endpoints must use HTTPS.');
    }
    if (pendingOAuth.has(server.id)) throw new Error('Sign-in is already in progress for this server.');

    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const controller = new AbortController();
    let settle;
    let settled = false;
    const result = new Promise(resolve => { settle = resolve; });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (value.error) controller.abort();
      settle(value);
    };
    const cancel = () => {
      controller.abort();
      finish({ error: new Error('Browser sign-in was canceled.') });
    };
    const callback = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.setHeader('Cache-Control', 'no-store');
      if (url.pathname !== '/oauth/callback') {
        response.writeHead(404).end('Not found');
        return;
      }
      if (url.searchParams.get('state') !== state) {
        response.writeHead(400).end('Invalid OAuth state.');
        return;
      }
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      if (error || !code) {
        response.writeHead(400).end('Sign-in failed. Return to Fauna for details.');
        finish({ error: new Error(error ? `OAuth authorization failed: ${error}` : 'OAuth callback did not include a code.') });
        return;
      }
      response.end('Authorization received. You can return to Fauna.');
      finish({ code });
    });
    pendingOAuth.set(server.id, cancel);
    res.on('close', cancel);
    const timer = setTimeout(() => finish({ error: new Error('Browser sign-in timed out. Start sign-in again.') }), 5 * 60 * 1000);
    try {
      await new Promise((resolve, reject) => {
        callback.once('error', reject);
        callback.listen(0, '127.0.0.1', resolve);
      });
      callback.on('error', error => finish({ error }));
      const redirectUri = `http://127.0.0.1:${callback.address().port}/oauth/callback`;
      _writeSse(res, 'start', `Preparing browser sign-in for ${server.name}...`);
      const registration = await fetch(discovery.registrationEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
        body: JSON.stringify({
          client_name: 'Fauna',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });
      const client = await registration.json();
      if (!registration.ok || !client.client_id) {
        throw new Error(`OAuth client registration failed: ${client.error_description || client.error || registration.status}`);
      }
      if (client.token_endpoint_auth_method && client.token_endpoint_auth_method !== 'none') {
        throw new Error('OAuth registration did not accept a public client (token_endpoint_auth_method=none).');
      }
      const authorizationUrl = new URL(discovery.authorizationEndpoint);
      const params = {
        client_id: client.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      };
      if (discovery.scopesSupported?.length) params.scope = discovery.scopesSupported.join(' ');
      if (discovery.resource) params.resource = discovery.resource;
      for (const [key, value] of Object.entries(params)) authorizationUrl.searchParams.set(key, value);
      if (settled) throw (await result).error;
      _writeSse(res, 'authorizationUrl', { url: authorizationUrl.toString() });
      const outcome = await result;
      if (outcome.error) throw outcome.error;
      const tokenParams = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code: outcome.code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      });
      if (discovery.resource) tokenParams.set('resource', discovery.resource);
      const tokenResponse = await fetch(discovery.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: tokenParams.toString(),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
      });
      const token = await tokenResponse.json();
      if (!tokenResponse.ok) throw new Error(`OAuth token exchange failed: ${token.error_description || token.error || tokenResponse.status}`);
      // Reload configuration after consent so edits or deletion during sign-in are not overwritten.
      const servers = readCustomMcpServers();
      const current = servers.find(s => s.id === server.id);
      if (!current || current.url !== server.url) throw new Error('MCP server configuration changed during sign-in. Start sign-in again.');
      _saveOAuthToken(current, servers, { ...token, client_id: client.client_id });
      _writeSse(res, 'exit', 0);
    } finally {
      clearTimeout(timer);
      controller.abort();
      res.removeListener('close', cancel);
      pendingOAuth.delete(server.id);
      callback.close();
      callback.closeAllConnections();
    }
  }

  async function _runDeviceCodeAuth(server, servers, req, res) {
    const discovery = server?.lifecycle?.authDiscovery || {};
    if (!discovery.deviceAuthorizationEndpoint || !discovery.tokenEndpoint) {
      throw new Error('OAuth device-code metadata is not available yet. Start the server once to discover authentication metadata.');
    }
    const clientId = _microsoftPublicClientId();
    const scope = _authScope(server);
    _writeSse(res, 'start', `Requesting Microsoft device code for ${server.name}...`);

    const deviceResp = await fetch(discovery.deviceAuthorizationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ client_id: clientId, scope }).toString(),
    });
    const deviceText = await deviceResp.text();
    let deviceJson = {};
    try { deviceJson = JSON.parse(deviceText || '{}'); } catch (_) {}
    if (!deviceResp.ok) throw new Error(deviceJson.error_description || deviceJson.error || deviceText || 'Device-code request failed');

    const verificationUrl = deviceJson.verification_uri || deviceJson.verification_url || deviceJson.verification_uri_complete;
    const userCode = deviceJson.user_code;
    if (!verificationUrl || !userCode || !deviceJson.device_code) throw new Error('Device-code response was incomplete');
    _writeSse(res, 'deviceCode', { url: verificationUrl, code: userCode });

    const expiresAt = Date.now() + Math.max(1, Number(deviceJson.expires_in || 900)) * 1000;
    const intervalMs = Math.max(1, Number(deviceJson.interval || 5)) * 1000;
    let closed = false;
    req.on('close', () => { closed = true; });

    while (!closed && Date.now() < expiresAt) {
      await new Promise(resolve => setTimeout(resolve, intervalMs));
      if (closed) return;
      const tokenResp = await fetch(discovery.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          client_id: clientId,
          device_code: deviceJson.device_code,
        }).toString(),
      });
      const tokenText = await tokenResp.text();
      let tokenJson = {};
      try { tokenJson = JSON.parse(tokenText || '{}'); } catch (_) {}
      if (tokenResp.ok && tokenJson.access_token) {
        _saveOAuthToken(server, servers, { ...tokenJson, client_id: clientId });
        _writeSse(res, 'exit', 0);
        return;
      }
      if (tokenJson.error === 'authorization_pending') continue;
      if (tokenJson.error === 'slow_down') continue;
      if (tokenJson.error === 'authorization_declined') throw new Error('Sign-in was declined.');
      if (tokenJson.error === 'expired_token') throw new Error('Device code expired. Start sign-in again.');
      throw new Error(tokenJson.error_description || tokenJson.error || tokenText || 'Token polling failed');
    }
    if (!closed) throw new Error('Device-code sign-in timed out.');
  }

  async function ensureHttpClient(server, servers, { signal } = {}) {
    let client = customMcpClients.get(server.id);
    if (client) return client;

    const resolved = _resolveHttpServerDefinition(server);
    client = new HttpMcpClient(resolved.url, resolved.headers);
    try {
      await client.getTools({ signal });
    } catch (e) {
      if (signal?.aborted) throw e;
      if (_isAuthError(e)) {
        const authDiscovery = await discoverOAuthMetadata(server, e);
        server.running = false;
        server.auth = { ...(server.auth || {}), ...resolved.authStatus, authorized: false, lastResolvedAt: new Date().toISOString() };
        server.lifecycle = {
          ...(server.lifecycle || {}),
          state: 'needs_auth',
          lastError: e.message,
          lastErrorAt: new Date().toISOString(),
          wwwAuthenticate: e.wwwAuthenticate || null,
          authDiscovery,
        };
        writeCustomMcpServers(servers);
      }
      throw e;
    }
    customMcpClients.set(server.id, client);
    server.running = true;
    server.auth = { ...(server.auth || {}), ...resolved.authStatus, authorized: true, lastResolvedAt: new Date().toISOString() };
    server.lifecycle = { ...(server.lifecycle || {}), state: 'running', lastResolvedAt: new Date().toISOString(), lastStartedAt: new Date().toISOString(), lastError: null, wwwAuthenticate: null };
    writeCustomMcpServers(servers);
    return client;
  }

  async function probeBrowserMcp() {
    try {
      const resp = await fetch('http://localhost:3341/health', { method: 'GET', signal: AbortSignal.timeout(2000) });
      return resp.ok;
    } catch (_) {
      return false;
    }
  }

  async function autoDetectBrowserMcp(opts = {}) {
    const spawnFallback = opts.spawnFallback !== false;
    const servers = readCustomMcpServers();

    // Legacy cleanup: this server used to be auto-created on startup.
    const legacyIdx = servers.findIndex(s => s.id === 'fauna-browser-mcp-auto' || s.autoDetected === true);
    if (legacyIdx !== -1) {
      const legacy = servers[legacyIdx];
      if (customMcpClients.has(legacy.id)) {
        customMcpClients.get(legacy.id).reset();
        customMcpClients.delete(legacy.id);
      }
      if (customMcpProcesses.has(legacy.id)) {
        try { customMcpProcesses.get(legacy.id).process.kill('SIGTERM'); } catch (_) {}
        customMcpProcesses.delete(legacy.id);
      }
      servers.splice(legacyIdx, 1);
      writeCustomMcpServers(servers);
    }

    const available = await probeBrowserMcp();

    const wasConnected = faunaMcpBrowserConnected;
    faunaMcpBrowserConnected = available;
    if (available && !faunaMcpConnectedAt) faunaMcpConnectedAt = new Date().toISOString();
    if (!available) faunaMcpConnectedAt = null;

    if (available !== wasConnected) {
      extBridge.broadcastStatus();
    }

    if (!available) {
      extBridge.setRelayBrowsers([]);
      if (spawnFallback && !bundledBrowserServerProc && bundledBrowserServerPath && fs.existsSync(bundledBrowserServerPath)) {
        // Race guard: re-probe :3341 immediately before spawning. The 10s
        // poll interval can miss a FaunaMCP launch that happened seconds
        // ago; without this second check Fauna's bundled child would call
        // killPortOwner(3340, 3341) and SIGKILL FaunaMCP's relay.
        const stillUnavailable = !(await probeBrowserMcp());
        if (!stillUnavailable) {
          faunaMcpBrowserConnected = true;
          if (!faunaMcpConnectedAt) faunaMcpConnectedAt = new Date().toISOString();
          extBridge.broadcastStatus();
          return;
        }
        try {
          const nodeBin = findNodeBinary() || process.execPath;
          if (nodeBin) {
            const browserServerCwd = path.join(faunaConfigDir, 'browser-server');
            fs.mkdirSync(browserServerCwd, { recursive: true });
            bundledBrowserServerProc = spawn(nodeBin, [bundledBrowserServerPath], {
              cwd: browserServerCwd,
              stdio: 'ignore',
              detached: false,
              env: { ...process.env }
            });
            bundledBrowserServerProc.on('exit', () => { bundledBrowserServerProc = null; });
            console.log('[custom-mcp] Started bundled browser server as fallback');
          }
        } catch (e) {
          console.error('[custom-mcp] Failed to start bundled browser server:', e.message);
        }
      }
      return;
    }

    try {
      const statusResp = await fetch('http://localhost:3341/ext-status', { signal: AbortSignal.timeout(2000) });
      if (statusResp.ok) {
        const statusData = await statusResp.json();
        extBridge.setRelayBrowsers((statusData.browsers || []).map(b => ({
          id: b.id,
          browser: b.browser,
          version: b.version || null,
          connectedAt: b.connectedAt || faunaMcpConnectedAt,
          activeTab: b.activeTab || null,
        })));
      }
    } catch (_) {}
  }

  function startAutoDetect(opts = {}) {
    autoDetectBrowserMcp(opts).catch(() => {});
    autoDetectPollTimer = setInterval(() => {
      autoDetectBrowserMcp(opts).catch(() => {});
    }, 10000);
  }

  function stopAutoDetect() {
    if (autoDetectPollTimer) {
      clearInterval(autoDetectPollTimer);
      autoDetectPollTimer = null;
    }
    if (bundledBrowserServerProc) {
      try { bundledBrowserServerProc.kill(); } catch (_) {}
      bundledBrowserServerProc = null;
    }
  }

  function cleanup() {
    stopAutoDetect();
    for (const cancel of pendingOAuth.values()) cancel();
    for (const [, proc] of customMcpProcesses) {
      try { proc.process.kill('SIGTERM'); } catch (_) {}
    }
    customMcpProcesses.clear();
    customMcpClients.clear();
  }

  async function getTools({ autoStartEnabled = false, cachedOnly = false, serverIds, throwOnError = false, signal, onProgress } = {}) {
    const servers = readCustomMcpServers();
    const selected = serverIds ? new Set(serverIds) : null;
    if (selected) {
      for (const id of selected) {
        if (!servers.some(s => s.id === id && s.enabled && s.transport === 'http')) {
          throw new Error(`Enabled HTTP MCP server ${id} not found`);
        }
      }
    }
    const tools = [];
    for (const server of servers.filter(s => s.enabled && s.transport === 'http' && (!selected || selected.has(s.id)) && (s.running || autoStartEnabled))) {
      signal?.throwIfAborted();
      if (cachedOnly) {
        tools.push(...(customMcpClients.get(server.id)?.toolsCache || []));
        continue;
      }
      onProgress?.({ serverId: server.id, serverName: server.name, state: 'connecting' });
      try {
        const client = customMcpClients.get(server.id) || await ensureHttpClient(server, servers, { signal });
        const serverTools = await client.getTools({ signal });
        tools.push(...serverTools);
        onProgress?.({ serverId: server.id, serverName: server.name, state: 'ready', toolCount: serverTools.length });
      } catch (e) {
        if (signal?.aborted) throw e;
        const authRequired = _isAuthError(e);
        Object.assign(e, { serverId: server.id, serverName: server.name, authRequired });
        customMcpClients.delete(server.id);
        server.running = false;
        if (authRequired) server.auth = { ...(server.auth || {}), authorized: false };
        server.lifecycle = { ...(server.lifecycle || {}), state: authRequired ? 'needs_auth' : 'error', lastError: e.message, lastErrorAt: new Date().toISOString() };
        writeCustomMcpServers(servers);
        onProgress?.({ serverId: server.id, serverName: server.name, state: 'error', error: e.message, authRequired });
        console.error(`[custom-mcp] Failed to get tools from ${server.name}:`, e.message);
        if (throwOnError) throw e;
      }
    }
    return tools;
  }

  async function getStatus({ includeTools = false, cachedOnly = false } = {}) {
    const servers = readCustomMcpServers();
    let toolCount = 0;
    const summaries = [];
    for (const server of servers) {
      const auth = _oauthStatus(server);
      const summary = {
        id: server.id,
        name: server.name,
        transport: server.transport,
        url: server.transport === 'http' ? server.url : null,
        enabled: !!server.enabled,
        running: !!server.running,
        auth,
        lifecycle: server.lifecycle || {},
        tools: [],
      };
      if (includeTools && server.enabled && server.transport === 'http' && server.running) {
        const client = customMcpClients.get(server.id);
        if (client) {
          try {
            const serverTools = cachedOnly ? (client.toolsCache || []) : await client.getTools();
            summary.tools = serverTools.map(t => t?.function?.name || t?.name).filter(Boolean);
            toolCount += summary.tools.length;
          } catch (e) {
            summary.error = e.message;
          }
        }
      }
      summaries.push(summary);
    }
    return {
      relay: { connected: faunaMcpBrowserConnected, connectedAt: faunaMcpConnectedAt },
      servers: summaries,
      enabledCount: summaries.filter(s => s.enabled).length,
      runningCount: summaries.filter(s => s.running).length,
      toolCount,
    };
  }

  async function getDiagnostics({ includeTools = false } = {}) {
    const status = await getStatus({ includeTools });
    const servers = status.servers.map(server => ({
      id: server.id,
      name: server.name,
      transport: server.transport,
      enabled: server.enabled,
      running: server.running,
      url: server.url,
      state: server.lifecycle?.state || (server.running ? 'running' : 'stopped'),
      lastStartedAt: server.lifecycle?.lastStartedAt || null,
      lastErrorAt: server.lifecycle?.lastErrorAt || null,
      lastError: server.lifecycle?.lastError ? String(server.lifecycle.lastError).slice(0, 1000) : null,
      auth: {
        requiresAuth: !!server.auth?.requiresAuth,
        authorized: !!server.auth?.authorized,
        hasCredential: !!server.auth?.hasCredential,
        hasDiscovery: !!server.lifecycle?.authDiscovery,
        deviceAuthAvailable: !!server.lifecycle?.authDiscovery?.deviceAuthorizationEndpoint,
        scopesSupported: Array.isArray(server.lifecycle?.authDiscovery?.scopesSupported)
          ? server.lifecycle.authDiscovery.scopesSupported.slice(0, 10)
          : [],
      },
      tools: includeTools ? server.tools : undefined,
      toolCount: includeTools ? server.tools.length : undefined,
    }));
    return {
      ok: true,
      schemaVersion: 1,
      relay: status.relay,
      counts: {
        total: servers.length,
        enabled: status.enabledCount,
        running: status.runningCount,
        needsAuth: servers.filter(s => s.auth.requiresAuth && !s.auth.authorized).length,
        errored: servers.filter(s => !!s.lastError).length,
        tools: status.toolCount,
      },
      servers,
    };
  }

  async function callTool(toolName, args, { serverId } = {}) {
    const servers = readCustomMcpServers();
    const server = servers.find(s => s.enabled && s.running && s.transport === 'http'
      && (!serverId || s.id === serverId)
      && customMcpClients.get(s.id)?.toolsCache?.some(t => t.function.name === toolName));
    if (!server) throw new Error(`Tool ${toolName} not found in any connected custom MCP server`);
    try {
      return await customMcpClients.get(server.id).callTool(toolName, args);
    } catch (e) {
      const authRequired = _isAuthError(e);
      Object.assign(e, { serverId: server.id, serverName: server.name, authRequired });
      if (authRequired) {
        customMcpClients.delete(server.id);
        server.running = false;
        server.auth = { ...(server.auth || {}), authorized: false };
        server.lifecycle = { ...(server.lifecycle || {}), state: 'needs_auth', lastError: e.message, lastErrorAt: new Date().toISOString() };
        writeCustomMcpServers(servers);
      }
      console.error(`[custom-mcp] Error calling ${toolName} on ${server.name}:`, e.message);
      throw e;
    }
  }

  function register(app) {
    app.get('/api/custom-mcp-servers', (req, res) => {
      const servers = readCustomMcpServers().map(s => ({
        ...s,
        auth: {
          ...(s.auth || {}),
          ..._oauthStatus(s),
        },
      }));
      res.json(servers);
    });

    app.get('/api/custom-mcp-servers/diagnostics', async (req, res) => {
      try {
        res.json(await getDiagnostics({ includeTools: req.query.includeTools === 'true' }));
      } catch (e) {
        res.status(500).json({ error: e.message });
      }
    });

    app.post('/api/custom-mcp-servers', (req, res) => {
      const { name, transport, command, args, env, envPassthrough, url } = req.body;
      if (!name) return res.status(400).json({ error: 'name required' });
      if (!transport) return res.status(400).json({ error: 'transport required' });
      if (transport === 'stdio' && !command) return res.status(400).json({ error: 'command required for stdio transport' });
      if (transport === 'http' && !url) return res.status(400).json({ error: 'url required for http transport' });

      const servers = readCustomMcpServers();
      const newServer = {
        id: `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name,
        transport,
        command: command || null,
        args: args || [],
        env: env || {},
        envPassthrough: envPassthrough || [],
        url: url || null,
        running: false,
        enabled: true,
        lifecycle: {
          configuredAt: new Date().toISOString(),
        },
        auth: {
          authorized: false,
        },
      };
      servers.push(newServer);
      writeCustomMcpServers(servers);
      res.status(201).json(newServer);
    });

    app.put('/api/custom-mcp-servers/:id', (req, res) => {
      const servers = readCustomMcpServers();
      const idx = servers.findIndex(s => s.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: 'Server not found' });

      const allowedKeys = [
        'name', 'transport', 'command', 'args', 'env', 'envPassthrough',
        'url', 'cwd', 'authHeader', 'oauthAuthUrl', 'enabled'
      ];
      const patch = {};
      for (const k of allowedKeys) {
        if (Object.prototype.hasOwnProperty.call(req.body || {}, k)) patch[k] = req.body[k];
      }
      const updated = _normalizeServerRecord({ ...servers[idx], ...patch, id: servers[idx].id });
      servers[idx] = updated;
      writeCustomMcpServers(servers);
      res.json(updated);
    });

    app.delete('/api/custom-mcp-servers/:id', (req, res) => {
      const servers = readCustomMcpServers();
      const server = servers.find(s => s.id === req.params.id);
      if (!server) return res.status(404).json({ error: 'Server not found' });

      if (customMcpClients.has(server.id)) {
        customMcpClients.get(server.id).reset();
        customMcpClients.delete(server.id);
      }
      if (customMcpProcesses.has(server.id)) {
        try { customMcpProcesses.get(server.id).process.kill('SIGTERM'); } catch (_) {}
        customMcpProcesses.delete(server.id);
      }

      const next = servers.filter(s => s.id !== req.params.id);
      writeCustomMcpServers(next);
      res.json({ ok: true });
    });

    app.post('/api/custom-mcp-servers/:id/start', async (req, res) => {
      const servers = readCustomMcpServers();
      const server = servers.find(s => s.id === req.params.id);
      if (!server) return res.status(404).json({ error: 'Server not found' });
      if (!server.enabled) return res.status(409).json({ error: 'Server is disabled' });

      if (server.transport === 'http') {
        try {
          await ensureHttpClient(server, servers);
          res.json({ ok: true, transport: 'http' });
        } catch (e) {
          const fresh = readCustomMcpServers().find(s => s.id === server.id) || server;
          res.status(_isAuthError(e) ? 401 : 500).json({
            error: e.message,
            authRequired: _isAuthError(e),
            wwwAuthenticate: e.wwwAuthenticate || fresh.lifecycle?.wwwAuthenticate || null,
            authDiscovery: fresh.lifecycle?.authDiscovery || null,
          });
        }
      } else if (server.transport === 'stdio') {
        try {
          if (!server.enabled) return res.status(409).json({ error: 'Server is disabled' });
          const env = { ...process.env, ...server.env };
          for (const key of server.envPassthrough || []) {
            if (process.env[key]) env[key] = process.env[key];
          }

          const proc = _exec(
            `${server.command} ${(server.args || []).join(' ')}`,
            { env, maxBuffer: 10 * 1024 * 1024 }
          );

          const logs = [];
          proc.stdout?.on('data', d => {
            const msg = d.toString();
            logs.push({ t: Date.now(), s: 'stdout', m: msg });
            if (logs.length > 200) logs.shift();
          });
          proc.stderr?.on('data', d => {
            const msg = d.toString();
            logs.push({ t: Date.now(), s: 'stderr', m: msg });
            if (logs.length > 200) logs.shift();
          });
          proc.on('exit', code => {
            logs.push({ t: Date.now(), s: 'info', m: `Process exited with code ${code}` });
            customMcpProcesses.delete(server.id);
            const srvs = readCustomMcpServers();
            const srv = srvs.find(s => s.id === server.id);
            if (srv) {
              srv.running = false;
              writeCustomMcpServers(srvs);
            }
          });

          customMcpProcesses.set(server.id, { process: proc, logs });
          server.running = true;
          server.lifecycle = { ...(server.lifecycle || {}), lastResolvedAt: new Date().toISOString(), lastStartedAt: new Date().toISOString() };
          writeCustomMcpServers(servers);
          res.json({ ok: true, pid: proc.pid, transport: 'stdio' });
        } catch (e) {
          res.status(500).json({ error: e.message });
        }
      } else {
        res.status(400).json({ error: 'Unknown transport' });
      }
    });

    app.post('/api/custom-mcp-servers/:id/stop', (req, res) => {
      const servers = readCustomMcpServers();
      const server = servers.find(s => s.id === req.params.id);
      if (!server) return res.status(404).json({ error: 'Server not found' });

      if (customMcpClients.has(server.id)) {
        customMcpClients.get(server.id).reset();
        customMcpClients.delete(server.id);
      }
      if (customMcpProcesses.has(server.id)) {
        try { customMcpProcesses.get(server.id).process.kill('SIGTERM'); } catch (_) {}
        customMcpProcesses.delete(server.id);
      }

      server.running = false;
      server.lifecycle = { ...(server.lifecycle || {}), state: 'stopped' };
      writeCustomMcpServers(servers);
      res.json({ ok: true });
    });

    app.get('/api/custom-mcp-servers/:id/logs', (req, res) => {
      const proc = customMcpProcesses.get(req.params.id);
      res.json({ logs: proc?.logs || [] });
    });

    app.get('/api/custom-mcp-servers/:id/auth-stream', async (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      });

      const servers = readCustomMcpServers();
      const server = servers.find(s => s.id === req.params.id);
      if (!server) {
        _writeSse(res, 'error', 'Server not found');
        _writeSse(res, 'exit', 1);
        res.end();
        return;
      }
      if (server.transport !== 'http') {
        _writeSse(res, 'error', 'Interactive OAuth sign-in is currently supported for HTTP MCP servers only.');
        _writeSse(res, 'exit', 1);
        res.end();
        return;
      }

      try {
        if (!server.lifecycle?.authDiscovery?.deviceAuthorizationEndpoint) {
          server.lifecycle = {
            ...(server.lifecycle || {}),
            authDiscovery: await discoverOAuthMetadata(server, { wwwAuthenticate: server.lifecycle?.wwwAuthenticate }),
          };
          writeCustomMcpServers(servers);
        }
        if (server.lifecycle?.authDiscovery?.deviceAuthorizationEndpoint) {
          await _runDeviceCodeAuth(server, servers, req, res);
        } else {
          await _runBrowserOAuth(server, res);
        }
      } catch (e) {
        _writeSse(res, 'error', e.message || String(e));
        _writeSse(res, 'exit', 1);
      } finally {
        res.end();
      }
    });

    app.get('/api/custom-mcp-servers/:id/oauth/status', (req, res) => {
      const server = readCustomMcpServers().find(s => s.id === req.params.id);
      if (!server) return res.status(404).json({ error: 'Server not found' });
      const status = _oauthStatus(server);
      res.json({
        authorized: status.authorized,
        requiresAuth: status.requiresAuth,
        hasCredential: status.hasCredential,
        wwwAuthenticate: server.lifecycle?.wwwAuthenticate || null,
        authDiscovery: server.lifecycle?.authDiscovery || null,
        state: server.lifecycle?.state || (server.running ? 'running' : 'stopped'),
      });
    });

    app.post('/api/custom-mcp-servers/:id/oauth/token', (req, res) => {
      const accessToken = String(req.body?.accessToken || '').trim();
      if (!accessToken) return res.status(400).json({ error: 'accessToken required' });

      const servers = readCustomMcpServers();
      const server = servers.find(s => s.id === req.params.id);
      if (!server) return res.status(404).json({ error: 'Server not found' });
      if (server.transport !== 'http') return res.status(400).json({ error: 'OAuth token is only supported for HTTP servers' });

      try {
        _saveOAuthToken(server, servers, { accessToken });
        res.json({ ok: true, authorized: true });
      } catch (e) {
        res.status(500).json({ error: e.message });
      }
    });

    app.post('/api/custom-mcp-servers/:id/refresh', async (req, res) => {
      const server = readCustomMcpServers().find(s => s.id === req.params.id);
      if (!server) return res.status(404).json({ error: 'Server not found' });
      if (server.transport !== 'http') return res.status(400).json({ error: 'Only HTTP servers can be refreshed' });

      const client = customMcpClients.get(server.id);
      if (!client) return res.status(400).json({ error: 'Server not running' });

      try {
        client.reset();
        const tools = await client.getTools();
        res.json({ ok: true, toolCount: tools.length });
      } catch (e) {
        res.status(500).json({ error: e.message });
      }
    });

    // FaunaMCP relay status — owned here because it inspects the
    // fauna-browser-mcp-auto HTTP client + Figma relay state.
    app.get('/api/faunamcp/status', async (_req, res) => {
      let connected = false;
      let toolCount = null;
      const url = 'http://localhost:3341';
      let figmaRelayAvailable = false;
      let appInstalled = false;

      try {
        const healthResp = await fetch('http://localhost:3341/health', {
          method: 'GET',
          signal: AbortSignal.timeout(2000)
        });
        if (healthResp.ok) {
          connected = true;
          try {
            const data = await healthResp.json();
            if (data.toolCount != null) toolCount = data.toolCount;
          } catch (_) {}
        }
      } catch (_) {}

      figmaRelayAvailable = !!getFigmaConnected();

      try {
        const mcpDir = new URL('../../faunaMCP-main', import.meta.url).pathname;
        appInstalled = fs.existsSync(mcpDir);
      } catch (_) {}

      if (connected && toolCount == null) {
        const servers = readCustomMcpServers();
        const autoEntry = servers.find(s => s.id === 'fauna-browser-mcp-auto');
        const client = autoEntry ? customMcpClients.get(autoEntry.id) : null;
        if (client) {
          try {
            const tools = await client.getTools();
            toolCount = tools.length;
          } catch (_) {}
        }
      }

      res.json({
        connected,
        url: connected ? url : undefined,
        toolCount,
        figmaRelayAvailable,
        install: { appInstalled }
      });
    });
  }

  return {
    register,
    startAutoDetect,
    stopAutoDetect,
    cleanup,
    getRelayState: () => ({ connected: faunaMcpBrowserConnected, connectedAt: faunaMcpConnectedAt }),
    getStatus,
    getDiagnostics,
    getTools,
    callTool,
  };
}
