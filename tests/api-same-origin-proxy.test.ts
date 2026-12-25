import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';

// src/proxy.ts applies the same-origin guard to every mutating /api request.
// These tests call the proxy directly with the headers Next fills in itself
// (Host, X-Forwarded-Host, X-Forwarded-Proto) and check whether it lets the
// request through (NextResponse.next(), marked x-middleware-next) or answers
// 403 itself.

delete process.env.MCK_TAILNET_HOSTS;
delete process.env.MCK_TAILNET_LOGINS;
delete process.env.MC_API_TOKEN;

let proxy: typeof import('../src/proxy').proxy;
let isApiPath: typeof import('../src/lib/same-origin-guard').isApiPath;
let isMutatingApiRequest: typeof import('../src/lib/same-origin-guard').isMutatingApiRequest;

const HOST = '127.0.0.1:3021';
const BASE = `http://${HOST}`;
const MUTATING = ['POST', 'PUT', 'PATCH', 'DELETE'];

function nextDefaults(host = HOST) {
  return { host, 'x-forwarded-host': host, 'x-forwarded-proto': 'http', 'x-forwarded-port': '3021' };
}

function request(method: string, pathname: string, headers: Record<string, string> = {}) {
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new NextRequest(`${BASE}${pathname}`, {
    method,
    headers: { ...nextDefaults(), ...headers },
    body: hasBody ? new TextEncoder().encode('{}') : undefined,
  });
}

function passedThrough(response: Response) {
  return response.headers.get('x-middleware-next') === '1';
}

async function assertRefused(response: Response, label: string) {
  assert.equal(response.status, 403, label);
  assert.equal(passedThrough(response), false, label);
  const body = (await response.json()) as { error?: string };
  assert.equal(body.error, 'Forbidden', label);
}

test.before(async () => {
  ({ proxy } = await import('../src/proxy'));
  ({ isApiPath, isMutatingApiRequest } = await import('../src/lib/same-origin-guard'));
});

test('cross-site mutating /api requests are refused with 403', async () => {
  for (const method of MUTATING) {
    await assertRefused(await proxy(request(method, '/api/tasks', { 'sec-fetch-site': 'cross-site' })), `${method} sec-fetch-site`);
    await assertRefused(await proxy(request(method, '/api/tasks/abc', { origin: 'https://example.com' })), `${method} origin`);
    await assertRefused(await proxy(request(method, '/api/workspaces', { origin: 'null' })), `${method} null origin`);
    await assertRefused(await proxy(request(method, '/api/tasks', { 'sec-fetch-site': 'same-site' })), `${method} same-site`);
  }
});

test('same-origin mutating /api requests pass through', async () => {
  for (const method of MUTATING) {
    assert.ok(passedThrough(await proxy(request(method, '/api/tasks', { 'sec-fetch-site': 'same-origin', origin: BASE }))), method);
    assert.ok(passedThrough(await proxy(request(method, '/api/tasks', { origin: BASE }))), `${method} origin only`);
    assert.ok(passedThrough(await proxy(request(method, '/api/tasks', { 'sec-fetch-site': 'none' }))), `${method} none`);
  }
  // localhost and 127.0.0.1 are different origins; a page on localhost talks
  // to localhost.
  const localhost = new NextRequest('http://localhost:3021/api/tasks', {
    method: 'POST',
    headers: { ...nextDefaults('localhost:3021'), origin: 'http://localhost:3021' },
    body: new TextEncoder().encode('{}'),
  });
  assert.ok(passedThrough(await proxy(localhost)));
});

test('mutating /api requests with neither Origin nor Sec-Fetch-Site pass through', async () => {
  for (const method of MUTATING) {
    assert.ok(passedThrough(await proxy(request(method, '/api/tasks'))), method);
  }
  // What Node's own fetch sends (server-to-server callers such as
  // charlie-orchestration): Sec-Fetch-Mode only.
  assert.ok(passedThrough(await proxy(request('POST', '/api/tasks/abc/activities', { 'sec-fetch-mode': 'cors', 'user-agent': 'node' }))));
});

test('GET, HEAD and OPTIONS are not checked, even cross-site', async () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    const headers = { 'sec-fetch-site': 'cross-site', origin: 'https://example.com' };
    assert.ok(passedThrough(await proxy(request(method, '/api/tasks', headers))), method);
  }
});

test('paths outside /api are not checked', async () => {
  const headers = { 'sec-fetch-site': 'cross-site', origin: 'https://example.com' };
  for (const pathname of ['/', '/workspace/default', '/metrics', '/apiary', '/settings']) {
    assert.ok(passedThrough(await proxy(request('POST', pathname, headers))), pathname);
  }
});

test('incoming webhooks (no browser headers) still reach their routes', async () => {
  for (const pathname of ['/api/webhooks/agent-completion', '/api/n8n/mck-sync-status', '/api/webhook-callback-deliveries']) {
    const signed = request('POST', pathname, {
      'content-type': 'application/json',
      'x-mck-signature': 'sha256=test',
      'user-agent': 'GitHub-Hookshot/abc',
    });
    assert.ok(passedThrough(await proxy(signed)), pathname);
  }
});

test('a cross-site request to a webhook path is still refused', async () => {
  await assertRefused(
    await proxy(request('POST', '/api/webhooks/agent-completion', { origin: 'https://example.com' })),
    'webhook from a foreign page',
  );
});

test('isApiPath covers unusual spellings of /api', () => {
  for (const pathname of [
    '/api',
    '/api/',
    '/api/tasks',
    '/API/tasks',
    '//api/tasks',
    '/%61pi/tasks',
    '/api%2Ftasks',
    '/%5Capi/tasks',
    // A malformed escape anywhere must not hide the /api prefix.
    '/%61pi/tasks/%ZZ',
    '/api/tasks/%E0%A4%A',
    '/x/%2e%2e/api/tasks',
    // Encoded dot segments inside an /api path must not resolve /api away.
    '/api/tasks/..%5c../activities',
    '/api/tasks/..%5c..',
    '/api/tasks/%2e%2e%2f%2e%2e',
    '/api/x/..%2f..%2f..',
  ]) {
    assert.equal(isApiPath(pathname), true, pathname);
  }
  for (const pathname of ['/', '/apiary', '/app/api', '/metrics', '/%E0%A4%A']) {
    assert.equal(isApiPath(pathname), false, pathname);
  }
});

test('a cross-site POST with a malformed escape in an encoded /api path is refused', async () => {
  for (const pathname of ['/%61pi/tasks/%ZZ', '/api/tasks/%ZZ', '/%41PI/tasks/%E0%A4%A']) {
    await assertRefused(await proxy(request('POST', pathname, { 'sec-fetch-site': 'cross-site' })), `${pathname} sec-fetch-site`);
    await assertRefused(await proxy(request('POST', pathname, { origin: 'https://example.com' })), `${pathname} origin`);
  }
});

test('a cross-site request with encoded dot segments inside an /api path is refused', async () => {
  for (const [method, pathname] of [
    ['POST', '/api/tasks/..%5c../activities'],
    ['DELETE', '/api/tasks/..%5c..'],
    ['POST', '/api/tasks/%2e%2e%2f%2e%2e'],
  ]) {
    await assertRefused(await proxy(request(method, pathname, { 'sec-fetch-site': 'cross-site' })), `${method} ${pathname} sec-fetch-site`);
    await assertRefused(await proxy(request(method, pathname, { origin: 'https://example.com' })), `${method} ${pathname} origin`);
  }
});

test('isMutatingApiRequest only matches POST, PUT, PATCH and DELETE', () => {
  for (const method of MUTATING) assert.equal(isMutatingApiRequest({ method, url: `${BASE}/api/x` }), true, method);
  assert.equal(isMutatingApiRequest({ method: 'post', url: `${BASE}/api/x` }), true);
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.equal(isMutatingApiRequest({ method, url: `${BASE}/api/x` }), false, method);
  }
  assert.equal(isMutatingApiRequest({ method: 'POST', url: 'not a url' }), false);
});

// True when a route module's source may export a POST, PUT, PATCH or DELETE
// handler. It errs towards true: a false match only makes the test below
// fail until someone looks, while a miss would leave a handler unguarded.
const MUTATING_HANDLER_NAMES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
function exportsMutatingHandler(source: string): boolean {
  // export function POST / export async function* POST / export const|let|var|class POST
  if (/\bexport\s+(?:async\s+)?(?:function\b\s*\*?|const\b|let\b|var\b|class\b)\s*(?:POST|PUT|PATCH|DELETE)\b/.test(source)) {
    return true;
  }
  // export const { GET, POST } = handlers (destructuring; any method name in the pattern counts)
  for (const match of source.matchAll(/\bexport\s+(?:const|let|var)\s*([{[][^=]*)=/g)) {
    if (/\b(?:POST|PUT|PATCH|DELETE)\b/.test(match[1] ?? '')) return true;
  }
  // export { POST }, export { GET, POST }, export { handler as POST }, export { POST } from './x'
  for (const match of source.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const specifier of (match[1] ?? '').split(',')) {
      const parts = specifier.trim().split(/\s+as\s+/);
      const exported = (parts[parts.length - 1] ?? '').trim().replace(/^['"]|['"]$/g, '');
      if (MUTATING_HANDLER_NAMES.has(exported)) return true;
    }
  }
  // export * from './x' hides its names, and CommonJS exports.POST = ...
  if (/\bexport\s*\*\s*from\b/.test(source)) return true;
  if (/\bexports\.(?:POST|PUT|PATCH|DELETE)\b/.test(source)) return true;
  return false;
}

test('exportsMutatingHandler catches every way to export a mutating handler', () => {
  const caught = [
    'export async function POST(request: Request) {}',
    'export function PUT() {}',
    'export function* PATCH() {}',
    'export const DELETE = handler;',
    'export let POST = handler;',
    'export var POST = handler;',
    "export { POST } from './x';",
    'export { GET, POST };',
    'export {GET,POST}',
    'export { handler as POST };',
    "export {\n  handler as DELETE,\n} from './handlers';",
    "export { 'POST' } from './x';",
    'export const { GET, POST } = handlers;',
    "export * from './handlers';",
    'exports.POST = handler;',
  ];
  for (const source of caught) assert.equal(exportsMutatingHandler(source), true, source);
  const ignored = [
    'export async function GET() {}',
    'export const dynamic = "force-dynamic";',
    'export { GET, HEAD };',
    'export { POST as default };',
    "import { POST } from './x';",
    'export const POSTED = 1;',
    'export function POSTer() {}',
  ];
  for (const source of ignored) assert.equal(exportsMutatingHandler(source), false, source);
});

test('every mutating route handler lives under src/app/api', () => {
  // The proxy guards by path, so a mutating handler outside /api would not
  // be covered. Keep this list empty or extend the guard.
  const root = path.join(process.cwd(), 'src', 'app');
  const outside: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (full !== path.join(root, 'api')) walk(full);
      } else if (/^route\.[cm]?[jt]sx?$/.test(entry.name)) {
        const source = fs.readFileSync(full, 'utf8');
        if (exportsMutatingHandler(source)) {
          outside.push(path.relative(process.cwd(), full));
        }
      }
    }
  };
  walk(root);
  assert.deepEqual(outside, []);
});

test('with MC_API_TOKEN set, forged same-origin headers get 401 and CSRF checks still apply', async () => {
  process.env.MC_API_TOKEN = 'proxy-test-token';
  try {
    const forged = await proxy(request('GET', '/api/tasks', { 'sec-fetch-site': 'same-origin', origin: BASE }));
    assert.equal(forged.status, 401);
    const page = await proxy(request('GET', '/workspace/default', { 'sec-fetch-site': 'same-origin' }));
    assert.equal(page.status, 303);
    const bearer = await proxy(request('GET', '/api/tasks', { authorization: 'Bearer proxy-test-token' }));
    assert.ok(passedThrough(bearer));
    // A valid token does not exempt a cross-site browser mutation from the CSRF guard.
    await assertRefused(
      await proxy(request('POST', '/api/tasks', { authorization: 'Bearer proxy-test-token', 'sec-fetch-site': 'cross-site' })),
      'cross-site with token',
    );
    const webhookPost = await proxy(request('POST', '/api/webhooks/agent-completion'));
    assert.ok(passedThrough(webhookPost));
    const webhookGet = await proxy(request('GET', '/api/webhooks/agent-completion'));
    assert.equal(webhookGet.status, 401);
  } finally {
    delete process.env.MC_API_TOKEN;
  }
});
