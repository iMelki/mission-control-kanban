import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

import {
  evaluateTailnetRequest,
  hostnameOf,
  parseTailnetHosts,
  parseTailnetLogins,
  readTailnetAccessConfig,
  tailnetDevOrigins,
} from '../src/lib/tailnet-access.mjs';

const HOST = 'desk-pc.tail1234.ts.net';
const LOGIN = 'owner@github';

function req(method: string, headers: Record<string, string>) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { method, headers: { get: (name: string) => map.get(name.toLowerCase()) ?? null } };
}

const configured = readTailnetAccessConfig({ MCK_TAILNET_HOSTS: HOST, MCK_TAILNET_LOGINS: LOGIN });

test('parseTailnetHosts accepts exact ts.net hostnames and lower-cases them', () => {
  assert.deepEqual(parseTailnetHosts(` ${HOST} , Other-Box.tail1234.ts.net,${HOST}`), {
    state: 'ok',
    values: [HOST, 'other-box.tail1234.ts.net'],
  });
  assert.deepEqual(parseTailnetHosts(undefined), { state: 'unset' });
  assert.deepEqual(parseTailnetHosts('  '), { state: 'unset' });
  assert.deepEqual(parseTailnetHosts(' , '), { state: 'unset' });
});

test('parseTailnetHosts: one malformed entry disables the whole setting', () => {
  for (const bad of [
    'ts.net',
    'tail1234.ts.net.evil.com',
    `${HOST}:3021`,
    `https://${HOST}`,
    '*.tail1234.ts.net',
    'desk-pc.example.com',
    'desk_pc.tail1234.ts.net',
    '-desk.tail1234.ts.net',
    '100.64.0.1',
  ]) {
    const parsed = parseTailnetHosts(`${HOST},${bad}`);
    assert.equal(parsed.state, 'invalid', bad);
  }
  assert.deepEqual(tailnetDevOrigins({ MCK_TAILNET_HOSTS: `${HOST},nope` }), []);
});

test('parseTailnetLogins accepts exact login names only', () => {
  assert.deepEqual(parseTailnetLogins('owner@github, someone@example.com'), {
    state: 'ok',
    values: ['owner@github', 'someone@example.com'],
  });
  for (const bad of ['owner', 'a b@github', '@github', 'owner@', 'a@b@c']) {
    assert.equal(parseTailnetLogins(bad).state, 'invalid', bad);
  }
});

test('hostnameOf drops the port and lower-cases', () => {
  assert.equal(hostnameOf('Desk-PC.tail1234.ts.net:3021'), HOST);
  assert.equal(hostnameOf('127.0.0.1:3021'), '127.0.0.1');
  assert.equal(hostnameOf('[::1]:3021'), '[::1]');
  assert.equal(hostnameOf(null), '');
});

test('unset: every request passes exactly as before', () => {
  const config = readTailnetAccessConfig({});
  assert.deepEqual(evaluateTailnetRequest(req('POST', { host: `${HOST}:3021`, origin: 'https://evil.test' }), config), {
    allowed: true,
  });
  assert.deepEqual(tailnetDevOrigins({}), []);
});

test('loopback requests are untouched when the feature is on', () => {
  for (const host of ['127.0.0.1:3021', 'localhost:3021', '[::1]:3021']) {
    assert.equal(evaluateTailnetRequest(req('POST', { host }), configured).allowed, true, host);
    assert.equal(
      evaluateTailnetRequest(req('DELETE', { host, origin: 'http://localhost:9999' }), configured).allowed,
      true,
      'loopback CSRF behaviour is unchanged',
    );
  }
});

test('listed host with a listed login passes reads and same-origin writes', () => {
  const host = `${HOST}:3021`;
  assert.equal(evaluateTailnetRequest(req('GET', { host, 'tailscale-user-login': LOGIN }), configured).allowed, true);
  assert.equal(
    evaluateTailnetRequest(
      req('POST', { host, 'tailscale-user-login': LOGIN, origin: `https://${host}`, 'sec-fetch-site': 'same-origin' }),
      configured,
    ).allowed,
    true,
  );
  // A non-browser client (curl) sends neither Origin nor Sec-Fetch-Site.
  assert.equal(evaluateTailnetRequest(req('PATCH', { host, 'tailscale-user-login': LOGIN }), configured).allowed, true);
  // A link from another site opening the board is a plain navigation.
  assert.equal(
    evaluateTailnetRequest(
      req('GET', { host, 'tailscale-user-login': LOGIN, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }),
      configured,
    ).allowed,
    true,
  );
});

test('listed host without a listed login is refused', () => {
  const host = `${HOST}:3021`;
  assert.equal(evaluateTailnetRequest(req('GET', { host }), configured).allowed, false);
  assert.equal(evaluateTailnetRequest(req('GET', { host, 'tailscale-user-login': 'stranger@github' }), configured).allowed, false);
  const noLogins = readTailnetAccessConfig({ MCK_TAILNET_HOSTS: HOST });
  assert.equal(evaluateTailnetRequest(req('GET', { host, 'tailscale-user-login': LOGIN }), noLogins).allowed, false);
  const badLogins = readTailnetAccessConfig({ MCK_TAILNET_HOSTS: HOST, MCK_TAILNET_LOGINS: `${LOGIN},oops` });
  assert.equal(evaluateTailnetRequest(req('GET', { host, 'tailscale-user-login': LOGIN }), badLogins).allowed, false);
});

test('Funnel requests are refused even with a login', () => {
  const host = `${HOST}:3021`;
  const decision = evaluateTailnetRequest(
    req('GET', { host, 'tailscale-user-login': LOGIN, 'tailscale-funnel-request': '?1' }),
    configured,
  );
  assert.equal(decision.allowed, false);
});

test('cross-site requests on the tailnet name are refused', () => {
  const host = `${HOST}:3021`;
  const base = { host, 'tailscale-user-login': LOGIN };
  const cases: Array<[string, Record<string, string>]> = [
    ['POST', { ...base, origin: 'https://evil.test' }],
    ['POST', { ...base, origin: `http://${host}` }],
    ['POST', { ...base, origin: `https://${HOST}:3001` }],
    ['POST', { ...base, origin: 'null' }],
    ['POST', { ...base, 'sec-fetch-site': 'cross-site' }],
    ['DELETE', { ...base, 'sec-fetch-site': 'same-site' }],
    ['GET', { ...base, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }],
    ['GET', { ...base, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors' }],
    ['POST', { ...base, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }],
  ];
  for (const [method, headers] of cases) {
    assert.equal(evaluateTailnetRequest(req(method, headers), configured).allowed, false, JSON.stringify(headers));
  }
});

test('tailnet-looking requests on an unlisted host, or with a malformed setting, are refused', () => {
  assert.equal(
    evaluateTailnetRequest(req('GET', { host: 'other.tail1234.ts.net', 'tailscale-user-login': LOGIN }), configured).allowed,
    false,
  );
  assert.equal(
    evaluateTailnetRequest(req('GET', { host: '127.0.0.1:3021', 'tailscale-user-login': LOGIN }), configured).allowed,
    false,
  );
  const broken = readTailnetAccessConfig({ MCK_TAILNET_HOSTS: `${HOST},bad host`, MCK_TAILNET_LOGINS: LOGIN });
  assert.equal(evaluateTailnetRequest(req('GET', { host: HOST, 'tailscale-user-login': LOGIN }), broken).allowed, false);
  assert.equal(evaluateTailnetRequest(req('POST', { host: '127.0.0.1:3021' }), broken).allowed, true);
});

test('next.config.mjs adds MCK_TAILNET_HOSTS to allowedDevOrigins only when set', async () => {
  const configUrl = pathToFileURL(path.join(process.cwd(), 'next.config.mjs')).href;
  const previous = process.env.MCK_TAILNET_HOSTS;
  try {
    delete process.env.MCK_TAILNET_HOSTS;
    const plain = (await import(`${configUrl}?unset`)).default;
    assert.deepEqual(plain.allowedDevOrigins, ['127.0.0.1']);
    process.env.MCK_TAILNET_HOSTS = HOST;
    const withHosts = (await import(`${configUrl}?set`)).default;
    assert.deepEqual(withHosts.allowedDevOrigins, ['127.0.0.1', HOST]);
  } finally {
    if (previous === undefined) delete process.env.MCK_TAILNET_HOSTS;
    else process.env.MCK_TAILNET_HOSTS = previous;
  }
});
