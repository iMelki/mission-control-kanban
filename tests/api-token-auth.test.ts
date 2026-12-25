import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import {
  SESSION_COOKIE,
  apiTokenHeaders,
  mayCarryApiToken,
  readApiToken,
  rejectUnauthenticatedRequest,
  safeNextPath,
  sessionCookieValue,
} from '../src/lib/api-token-auth';
import { loginPageResponse, loginSubmitResponse } from '../src/lib/api-session';
import { localMissionControlUrl } from '../src/lib/config';
import { triggerPlanningDispatch } from '../src/lib/planning-dispatch';

const require = createRequire(import.meta.url);
const client = require('../scripts/api-token-client.js');

const HOST = '127.0.0.1:3021';
const TOKEN = 'test-token-123';

function req(path: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Request(`http://${HOST}${path}`, { method, headers: { host: HOST, ...headers } });
}

async function status(path: string, headers: Record<string, string> = {}, method = 'GET') {
  const response = await rejectUnauthenticatedRequest(req(path, headers, method), TOKEN);
  return response ? response.status : null;
}

async function cookieHeader() {
  return `${SESSION_COOKIE}=${await sessionCookieValue(TOKEN)}`;
}

test('readApiToken treats unset and blank as off', () => {
  assert.equal(readApiToken({}), null);
  assert.equal(readApiToken({ MC_API_TOKEN: '   ' }), null);
  assert.equal(readApiToken({ MC_API_TOKEN: ' abc ' }), 'abc');
});

test('auth off: every request passes', async () => {
  assert.equal(await rejectUnauthenticatedRequest(req('/api/tasks'), null), null);
  assert.equal(await rejectUnauthenticatedRequest(req('/api/tasks', {}, 'POST'), null), null);
  assert.equal(await rejectUnauthenticatedRequest(req('/workspace/default'), null), null);
});

test('auth on: API requests without proof get 401', async () => {
  const response = await rejectUnauthenticatedRequest(req('/api/tasks'), TOKEN);
  assert.ok(response);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('www-authenticate'), 'Bearer');
  assert.deepEqual(await response.json(), { error: 'Unauthorized' });
});

test('auth on: forged same-origin headers are not authentication', async () => {
  // Any HTTP client can send these; they must not stand in for the token.
  assert.equal(await status('/api/tasks', { 'sec-fetch-site': 'same-origin' }), 401);
  assert.equal(await status('/api/tasks', { origin: `http://${HOST}` }), 401);
  assert.equal(await status('/api/tasks', { origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' }, 'POST'), 401);
  assert.equal(await status('/api/tasks', { referer: `http://${HOST}/` }), 401);
});

test('auth on: bearer token passes, wrong token fails', async () => {
  assert.equal(await status('/api/tasks', { authorization: `Bearer ${TOKEN}` }), null);
  assert.equal(await status('/api/tasks', { authorization: `bearer ${TOKEN}` }), null);
  assert.equal(await status('/api/tasks', { authorization: 'Bearer nope' }), 401);
  assert.equal(await status('/api/tasks', { authorization: `Bearer ${TOKEN}x` }), 401);
  assert.equal(await status('/api/tasks', { authorization: TOKEN }), 401);
});

test('auth on: the session cookie passes; a wrong or raw-token cookie fails', async () => {
  assert.equal(await status('/api/tasks', { cookie: await cookieHeader() }), null);
  assert.equal(await status('/api/tasks', { cookie: `other=1; ${await cookieHeader()}` }), null);
  assert.equal(await status('/workspace/default', { cookie: await cookieHeader() }), null);
  assert.equal(await status('/api/tasks', { cookie: `${SESSION_COOKIE}=nope` }), 401);
  assert.equal(await status('/api/tasks', { cookie: `${SESSION_COOKIE}=${TOKEN}` }), 401);
  // A cookie made for another token does not carry over.
  assert.equal(
    (await rejectUnauthenticatedRequest(req('/api/tasks', { cookie: await cookieHeader() }), 'rotated-token'))?.status,
    401,
  );
});

test('auth on: pages without proof are sent to sign-in, keeping where they were going', async () => {
  const response = await rejectUnauthenticatedRequest(req('/workspace/default?tab=board'), TOKEN);
  assert.ok(response);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), `http://${HOST}/api/auth/login?next=${encodeURIComponent('/workspace/default?tab=board')}`);
  assert.equal(await status('/'), 303);
  // A forged same-origin page request is still sent to sign-in.
  assert.equal(await status('/', { 'sec-fetch-site': 'same-origin' }), 303);
  // Non-GET page requests are refused outright.
  assert.equal(await status('/workspace/default', {}, 'POST'), 401);
});

test('auth on: sign-in page and static assets stay reachable', async () => {
  assert.equal(await status('/api/auth/login'), null);
  assert.equal(await status('/api/auth/login', {}, 'POST'), null);
  assert.equal(await status('/api/auth/logout', {}, 'POST'), null);
  assert.equal(await status('/_next/static/chunks/app.js'), null);
  assert.equal(await status('/favicon.ico'), null);
  // Dot segments do not ride the exemptions.
  assert.equal(await status('/_next/static/../../api/tasks'), 401);
  assert.equal(await status('/api/auth/login/%2e%2e/tasks'), 401);
});

test('auth on: only the signed webhook POST is exempt', async () => {
  assert.equal(await status('/api/webhooks/agent-completion', {}, 'POST'), null);
  // GET lists recent completion events and has no signature check.
  assert.equal(await status('/api/webhooks/agent-completion'), 401);
  assert.equal(await status('/api/webhooks/agent-completion', {}, 'HEAD'), 401);
  assert.equal(await status('/api/webhooks/agent-completion', {}, 'PUT'), 401);
  assert.equal(await status('/api/webhooks/agent-completion', { authorization: `Bearer ${TOKEN}` }), null);
  assert.equal(await status('/api/webhooks/agent-completion', { cookie: await cookieHeader() }), null);
  // Encoded spellings do not get the exemption.
  assert.equal(await status('/api/webhooks/%2e%2e/tasks', {}, 'POST'), 401);
});

test('auth on: SSE stream accepts ?token=, other routes do not', async () => {
  assert.equal(await status(`/api/events/stream?token=${TOKEN}`), null);
  assert.equal(await status('/api/events/stream?token=nope'), 401);
  assert.equal(await status(`/api/tasks?token=${TOKEN}`), 401);
  assert.equal(await status('/api/events/stream', { cookie: await cookieHeader() }), null);
});

test('auth on: unusual spellings of /api are still covered', async () => {
  assert.equal(await status('/API/tasks'), 401);
  assert.equal(await status('//api//tasks'), 401);
  assert.equal(await status('/%61pi/tasks'), 401);
});

test('safeNextPath keeps only same-site relative paths', () => {
  assert.equal(safeNextPath('/workspace/default?x=1'), '/workspace/default?x=1');
  assert.equal(safeNextPath(null), '/');
  assert.equal(safeNextPath('https://evil.example/'), '/');
  assert.equal(safeNextPath('//evil.example/'), '/');
  assert.equal(safeNextPath('/\\evil.example/'), '/');
  assert.equal(safeNextPath('/\nSet-Cookie:x'), '/');
});

test('sign-in: right token sets an HttpOnly SameSite=Strict cookie that the gate accepts', async () => {
  const env = { MC_API_TOKEN: TOKEN };
  const response = await loginSubmitResponse(req('/api/auth/login', {}, 'POST'), { token: TOKEN, next: '/workspace/default' }, env);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/workspace/default');
  const setCookie = response.headers.get('set-cookie') ?? '';
  assert.match(setCookie, new RegExp(`^${SESSION_COOKIE}=[0-9a-f]{64};`));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.doesNotMatch(setCookie, /Secure/);
  assert.ok(!setCookie.includes(TOKEN), 'the cookie must not hold the raw token');
  const cookie = setCookie.split(';')[0];
  assert.equal(await status('/api/tasks', { cookie }), null);
});

test('sign-in: Secure is set behind https', async () => {
  const response = await loginSubmitResponse(
    req('/api/auth/login', { 'x-forwarded-proto': 'https' }, 'POST'),
    { token: TOKEN, next: null },
    { MC_API_TOKEN: TOKEN },
  );
  assert.match(response.headers.get('set-cookie') ?? '', /; Secure/);
  assert.equal(response.headers.get('location'), '/');
});

test('sign-in: wrong token sets no cookie; open redirects are dropped', async () => {
  const env = { MC_API_TOKEN: TOKEN };
  const wrong = await loginSubmitResponse(req('/api/auth/login', {}, 'POST'), { token: 'nope', next: '/' }, env);
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get('set-cookie'), null);
  const missing = await loginSubmitResponse(req('/api/auth/login', {}, 'POST'), { token: null, next: '/' }, env);
  assert.equal(missing.status, 401);
  const offsite = await loginSubmitResponse(req('/api/auth/login', {}, 'POST'), { token: TOKEN, next: '//evil.example' }, env);
  assert.equal(offsite.headers.get('location'), '/');
});

test('sign-in page escapes next and is not served when auth is off', async () => {
  const page = loginPageResponse(req('/api/auth/login?next=%2F%22%3E%3Cscript%3E'), { MC_API_TOKEN: TOKEN });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(!html.includes('"><script>'));
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;'));
  const off = loginPageResponse(req('/api/auth/login'), {});
  assert.equal(off.status, 303);
});

test('mayCarryApiToken allows only https or loopback http', () => {
  for (const ok of ['https://board.example.com', 'http://localhost:3021', 'http://127.0.0.1:3021', 'http://[::1]:3021', 'http://app.localhost']) {
    assert.equal(mayCarryApiToken(ok), true, ok);
  }
  for (const bad of ['http://192.168.1.5:3021', 'http://board.example.com', 'http://localhost.evil.example', 'ftp://localhost', 'not a url', 'https://user:pw@board.example.com']) {
    assert.equal(mayCarryApiToken(bad), false, bad);
  }
});

test('apiTokenHeaders: empty when auth is off or the destination is plain-HTTP remote', () => {
  const env = { MC_API_TOKEN: TOKEN };
  assert.deepEqual(apiTokenHeaders('http://localhost:3021', {}), {});
  assert.deepEqual(apiTokenHeaders('http://localhost:3021', env), { Authorization: `Bearer ${TOKEN}` });
  assert.deepEqual(apiTokenHeaders('https://board.example.com', env), { Authorization: `Bearer ${TOKEN}` });
  assert.deepEqual(apiTokenHeaders('http://10.0.0.7:3021', env), {});
});

test('localMissionControlUrl follows PORT and defaults to the app port 3021', () => {
  assert.equal(localMissionControlUrl({}), 'http://localhost:3021');
  assert.equal(localMissionControlUrl({ PORT: '4100' }), 'http://localhost:4100');
  assert.equal(localMissionControlUrl({ PORT: 'nope' }), 'http://localhost:3021');
});

test('planning dispatch sends the token and reports a refused dispatch as failed', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fail = await triggerPlanningDispatch('task-1', {
    env: { MC_API_TOKEN: TOKEN, PORT: '3021' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: false, status: 401, json: async () => ({}), text: async () => 'Unauthorized' };
    },
  });
  assert.equal(calls[0].url, 'http://localhost:3021/api/tasks/task-1/dispatch');
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(fail, { ok: false, status: 401, error: 'Dispatch failed with HTTP 401' });

  const ok = await triggerPlanningDispatch('task-1', {
    env: {},
    fetchImpl: async (_url, init) => {
      assert.equal((init.headers as Record<string, string>).Authorization, undefined);
      return { ok: true, status: 200, json: async () => ({ success: true }), text: async () => '' };
    },
  });
  assert.deepEqual(ok, { ok: true, status: 200 });

  const thrown = await triggerPlanningDispatch('task-1', {
    env: {},
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.deepEqual(thrown, { ok: false, status: null, error: 'ECONNREFUSED' });
});

test('script client agrees with the server on the cookie and the destination rule', async () => {
  assert.equal(client.sessionCookieValue(TOKEN), await sessionCookieValue(TOKEN));
  assert.equal(client.SESSION_COOKIE, SESSION_COOKIE);
  for (const target of ['https://a.example', 'http://localhost:3021', 'http://10.0.0.7:3021', 'http://[::1]:1']) {
    assert.equal(client.mayCarryApiToken(target), mayCarryApiToken(target), target);
    assert.deepEqual(client.apiTokenHeaders(target, { MC_API_TOKEN: TOKEN }), apiTokenHeaders(target, { MC_API_TOKEN: TOKEN }));
  }
  const cookie = client.sessionCookieFor('http://127.0.0.1:3021', { MC_API_TOKEN: TOKEN });
  assert.equal(cookie.name, SESSION_COOKIE);
  assert.equal(cookie.domain, '127.0.0.1');
  assert.equal(cookie.sameSite, 'Strict');
  assert.equal(client.sessionCookieFor('http://10.0.0.7:3021', { MC_API_TOKEN: TOKEN }), null);
  assert.equal(client.sessionCookieFor('http://127.0.0.1:3021', {}), null);
});

test('client config: reads settings saved under the old key, saves under the versioned one', async () => {
  const store = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  g.window = {};
  g.localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
  try {
    const { getConfig, updateConfig, resetConfig } = await import('../src/lib/config');
    store.set('mission-control-config', JSON.stringify({ defaultProjectName: 'legacy' }));
    assert.equal(getConfig().defaultProjectName, 'legacy');
    updateConfig({ defaultProjectName: 'saved' });
    assert.equal(store.has('mission-control-config'), false);
    assert.equal(JSON.parse(store.get('mission-control-config:v1') ?? '{}').defaultProjectName, 'saved');
    assert.equal(getConfig().defaultProjectName, 'saved');
    resetConfig();
    assert.equal(store.size, 0);
  } finally {
    delete g.window;
    delete g.localStorage;
  }
});
