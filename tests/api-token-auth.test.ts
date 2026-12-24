import test from 'node:test';
import assert from 'node:assert/strict';

import { apiTokenHeaders, readApiToken, rejectUnauthenticatedApiRequest } from '../src/lib/api-token-auth';

const HOST = '127.0.0.1:3021';
const TOKEN = 'test-token-123';

function req(path: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Request(`http://${HOST}${path}`, { method, headers: { host: HOST, ...headers } });
}

test('readApiToken treats unset and blank as off', () => {
  assert.equal(readApiToken({}), null);
  assert.equal(readApiToken({ MC_API_TOKEN: '   ' }), null);
  assert.equal(readApiToken({ MC_API_TOKEN: ' abc ' }), 'abc');
});

test('apiTokenHeaders is empty when auth is off', () => {
  assert.deepEqual(apiTokenHeaders({}), {});
  assert.deepEqual(apiTokenHeaders({ MC_API_TOKEN: TOKEN }), { Authorization: `Bearer ${TOKEN}` });
});

test('auth off: every request passes', () => {
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks'), null), null);
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', {}, 'POST'), null), null);
});

test('auth on: non-API paths pass', () => {
  assert.equal(rejectUnauthenticatedApiRequest(req('/'), TOKEN), null);
  assert.equal(rejectUnauthenticatedApiRequest(req('/workspace/default'), TOKEN), null);
});

test('auth on: requests without a token get 401', async () => {
  const response = rejectUnauthenticatedApiRequest(req('/api/tasks'), TOKEN);
  assert.ok(response);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('www-authenticate'), 'Bearer');
  assert.deepEqual(await response.json(), { error: 'Unauthorized' });
});

test('auth on: bearer token passes, wrong token fails', () => {
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { authorization: `Bearer ${TOKEN}` }), TOKEN), null);
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { authorization: `bearer ${TOKEN}` }), TOKEN), null);
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { authorization: 'Bearer nope' }), TOKEN)?.status, 401);
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { authorization: `Bearer ${TOKEN}x` }), TOKEN)?.status, 401);
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { authorization: TOKEN }), TOKEN)?.status, 401);
});

test('auth on: same-origin browser requests pass', () => {
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { 'sec-fetch-site': 'same-origin' }), TOKEN), null);
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { origin: `http://${HOST}` }, 'POST'), TOKEN), null);
});

test('auth on: cross-site and typed-URL browser requests need the token', () => {
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { 'sec-fetch-site': 'cross-site' }), TOKEN)?.status, 401);
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { 'sec-fetch-site': 'none' }), TOKEN)?.status, 401);
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { origin: 'http://evil.example' }), TOKEN)?.status, 401);
  // A Referer alone is not trusted.
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/tasks', { referer: `http://${HOST}/` }), TOKEN)?.status, 401);
});

test('auth on: webhooks keep their own signature checks', () => {
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/webhooks/agent-completion', {}, 'POST'), TOKEN), null);
  // Encoded spellings do not get the exemption.
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/webhooks/%2e%2e/tasks'), TOKEN)?.status, 401);
});

test('auth on: SSE stream accepts ?token=, other routes do not', () => {
  assert.equal(rejectUnauthenticatedApiRequest(req(`/api/events/stream?token=${TOKEN}`), TOKEN), null);
  assert.equal(rejectUnauthenticatedApiRequest(req('/api/events/stream?token=nope'), TOKEN)?.status, 401);
  assert.equal(rejectUnauthenticatedApiRequest(req(`/api/tasks?token=${TOKEN}`), TOKEN)?.status, 401);
});

test('auth on: unusual spellings of /api are still covered', () => {
  assert.equal(rejectUnauthenticatedApiRequest(req('/API/tasks'), TOKEN)?.status, 401);
  assert.equal(rejectUnauthenticatedApiRequest(req('//api//tasks'), TOKEN)?.status, 401);
  assert.equal(rejectUnauthenticatedApiRequest(req('/%61pi/tasks'), TOKEN)?.status, 401);
});
