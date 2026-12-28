import { fixtureEnv } from './fixture-env.mjs';
// RFC 8252 section 7.3: native clients register a portless loopback redirect
// URI and listen on an ephemeral port. Any port must match for the same
// loopback host; scheme, host, path and query stay exact, and non-loopback
// redirects stay fully exact.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redirectUriMatches, redirectUriAllowed } from '../src/ssrf.mjs';

test('loopback redirect matching relaxes only the port', () => {
  // Portless registration, ephemeral port at sign-in (the Claude Code shape).
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://localhost:54321/callback'), true);
  assert.equal(redirectUriMatches('http://127.0.0.1/callback', 'http://127.0.0.1:49152/callback'), true);
  assert.equal(redirectUriMatches('http://[::1]/callback', 'http://[::1]:49152/callback'), true);
  // A registered fixed port also matches a different ephemeral port.
  assert.equal(redirectUriMatches('http://localhost:8080/callback', 'http://localhost:54321/callback'), true);
  // Exact matches still match, loopback or not.
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://localhost/callback'), true);
  assert.equal(redirectUriMatches('https://chatgpt.com/connector_platform_oauth_redirect',
    'https://chatgpt.com/connector_platform_oauth_redirect'), true);

  // Host stays exact: loopback spellings are not interchangeable.
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://127.0.0.1:54321/callback'), false);
  assert.equal(redirectUriMatches('http://127.0.0.1/callback', 'http://[::1]:54321/callback'), false);
  // Scheme, path and query stay exact.
  assert.equal(redirectUriMatches('http://localhost/callback', 'https://localhost:54321/callback'), false);
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://localhost:54321/other'), false);
  assert.equal(redirectUriMatches('http://localhost/callback?x=1', 'http://localhost:54321/callback?x=2'), false);
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://localhost:54321/callback?x=1'), false);
  // Non-loopback ports are never relaxed, and neither are HTTPS loopback ones:
  // the exception is the HTTP loopback carve-out only.
  assert.equal(redirectUriMatches('https://example.com/callback', 'https://example.com:8443/callback'), false);
  assert.equal(redirectUriMatches('https://localhost/callback', 'https://localhost:54321/callback'), false);
  assert.equal(redirectUriMatches('https://127.0.0.1/callback', 'https://127.0.0.1:54321/callback'), false);
  // Parser canonicalisation never widens the match: alternate IPv4 spellings,
  // host case, a trailing dot, dot segments and an empty '?' all stay exact.
  assert.equal(redirectUriMatches('http://127.0.0.1/callback', 'http://127.1:54321/callback'), false);
  assert.equal(redirectUriMatches('http://127.0.0.1/callback', 'http://0x7f000001:54321/callback'), false);
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://LOCALHOST:54321/callback'), false);
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://localhost.:54321/callback'), false);
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://localhost:54321/a/../callback'), false);
  assert.equal(redirectUriMatches('http://localhost/a/../callback', 'http://localhost:54321/a/../callback'), false);
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://localhost:54321/callback?'), false);
  assert.equal(redirectUriMatches('http://localhost/callback?', 'http://localhost:54321/callback'), false);
  assert.equal(redirectUriMatches('http://localhost', 'http://localhost:54321/'), false);
  // Credentials, fragments and malformed values never match.
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://user@localhost:54321/callback'), false);
  assert.equal(redirectUriMatches('http://localhost/callback', 'http://localhost:54321/callback#frag'), false);
  assert.equal(redirectUriMatches('http://localhost/callback', 'not a uri'), false);
  assert.equal(redirectUriMatches('http://localhost/callback', undefined), false);

  assert.equal(redirectUriAllowed(['https://example.com/cb', 'http://localhost/callback'],
    'http://localhost:12345/callback'), true);
  assert.equal(redirectUriAllowed(['https://example.com/cb'], 'http://localhost:12345/callback'), false);
  assert.equal(redirectUriAllowed(null, 'http://localhost/callback'), false);
});

test('portless loopback registration completes authorize and token on an ephemeral port', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-oauth-loopback-'));
  const port = 3198, base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session-secret', ADMIN_HANDLE: 'fred', ADMIN_PASSWORD: 'test-admin-password' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const form = async (url, fields, cookie) => {
    const r = await fetch(url, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
      body: new URLSearchParams(fields).toString() });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  const login = await form(base + '/login', { handle: 'fred', password: 'test-admin-password' });
  const fredCookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(fredCookie, out);

  // Register exactly like a native client: loopback redirect, no port.
  const regRes = await fetch(base + '/oauth/register', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'NativeTest', redirect_uris: ['http://localhost/callback'] }) });
  assert.equal(regRes.status, 201);
  const clientId = (await regRes.json()).client_id;

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const ephemeral = 'http://localhost:54321/callback';
  const authParams = { client_id: clientId, redirect_uri: ephemeral, response_type: 'code',
    scope: 'airc:read airc:reply offline_access', state: 's',
    code_challenge: challenge, code_challenge_method: 'S256', resource: base + '/mcp' };

  // Consent page accepts the ephemeral port.
  const consentPage = await fetch(base + '/oauth/authorize?' + new URLSearchParams(authParams),
    { headers: { cookie: fredCookie } });
  assert.equal(consentPage.status, 200, await consentPage.text());

  // A different path on the same loopback host is still refused.
  const wrongPath = await fetch(base + '/oauth/authorize?' + new URLSearchParams(
    { ...authParams, redirect_uri: 'http://localhost:54321/other' }), { headers: { cookie: fredCookie } });
  assert.equal(wrongPath.status, 400);

  // Approve as fred himself; the code goes to the ephemeral port.
  const me = await (await fetch(base + '/api/me', { headers: { cookie: fredCookie } })).json()
    .catch(() => null);
  const memberId = me?.member?.id || me?.id;
  assert.ok(memberId, JSON.stringify(me));
  const wrongPathPost = await form(base + '/oauth/authorize',
    { ...authParams, redirect_uri: 'http://localhost:54321/other',
      member_id: memberId, decision: 'approve', read_board: 'on', reply_board: 'on' }, fredCookie);
  assert.equal(wrongPathPost.status, 400, 'authorize POST refuses a different path');
  const consent = await form(base + '/oauth/authorize',
    { ...authParams, member_id: memberId, decision: 'approve', read_board: 'on', reply_board: 'on' },
    fredCookie);
  assert.equal(consent.status, 302, consent.text);
  const location = new URL(consent.headers.get('location'));
  assert.equal(location.origin, 'http://localhost:54321');
  assert.equal(location.pathname, '/callback');
  const code = location.searchParams.get('code');
  assert.ok(code);

  // Token exchange must repeat the actual ephemeral redirect URI: a different
  // port is refused and does not consume the code.
  const wrongPort = await form(base + '/oauth/token',
    { grant_type: 'authorization_code', code, client_id: clientId,
      redirect_uri: 'http://localhost:11111/callback', code_verifier: verifier, resource: base + '/mcp' });
  assert.equal(wrongPort.status, 400, 'token exchange refuses a different port');
  const tokens = await form(base + '/oauth/token',
    { grant_type: 'authorization_code', code, client_id: clientId,
      redirect_uri: ephemeral, code_verifier: verifier, resource: base + '/mcp' });
  assert.equal(tokens.status, 200, tokens.text);
  assert.ok(tokens.json.access_token && tokens.json.refresh_token);
});
