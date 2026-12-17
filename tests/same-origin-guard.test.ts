import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mck-same-origin-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'mission-control-test.db');
process.env.MISSION_CONTROL_URL = 'http://127.0.0.1:3021';

let rejectCrossSiteRequest: typeof import('../src/lib/same-origin-guard').rejectCrossSiteRequest;
let readGuardedJsonBody: typeof import('../src/lib/same-origin-guard').readGuardedJsonBody;
let POST: typeof import('../src/app/api/dispatch-attempts/retention/route').POST;
let closeDb: typeof import('../src/lib/db').closeDb;
let queryOne: typeof import('../src/lib/db').queryOne;
let run: typeof import('../src/lib/db').run;

const HOST = '127.0.0.1:3021';
const URL_BASE = `http://${HOST}/api/dispatch-attempts/retention`;

// Builds a POST whose headers are exactly the ones given. The body is sent as
// bytes, so Request does not add a Content-Type of its own (a string body
// would get text/plain;charset=UTF-8). Pass null for no body at all.
function req(headers: Record<string, string>, body: string | null = '{"dry_run":false}', url = URL_BASE) {
  const request = new Request(url, {
    method: 'POST',
    headers,
    body: body === null ? undefined : new TextEncoder().encode(body),
  });
  const sentContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type');
  if (!sentContentType) {
    assert.equal(request.headers.get('content-type'), null, 'test request must not carry an implicit Content-Type');
  }
  return request;
}

function seedOldAttempt() {
  const oldDate = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
  run(
    `INSERT OR IGNORE INTO tasks (id, title, description, status, priority, workspace_id, business_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['task-retention', 'Old task', '', 'assigned', 'normal', 'default', 'default', oldDate, oldDate]
  );
  run(
    `INSERT OR IGNORE INTO task_dispatch_attempts (id, task_id, runtime_type, status, attempt_number, message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ['attempt-retention', 'task-retention', 'webhook', 'failed', 1, 'old failure', oldDate]
  );
}

function attemptCount() {
  return queryOne<{ count: number }>('SELECT COUNT(*) as count FROM task_dispatch_attempts WHERE id = ?', ['attempt-retention'])?.count;
}

test.before(async () => {
  const guard = await import('../src/lib/same-origin-guard');
  const route = await import('../src/app/api/dispatch-attempts/retention/route');
  const dbModule = await import('../src/lib/db');
  rejectCrossSiteRequest = guard.rejectCrossSiteRequest;
  readGuardedJsonBody = guard.readGuardedJsonBody;
  POST = route.POST;
  closeDb = dbModule.closeDb;
  queryOne = dbModule.queryOne;
  run = dbModule.run;
});

test.after(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// --- rejectCrossSiteRequest: Sec-Fetch-Site decides when present ---

test('Sec-Fetch-Site same-origin or none passes', () => {
  for (const site of ['same-origin', 'none', 'Same-Origin']) {
    assert.equal(rejectCrossSiteRequest(req({ host: HOST, 'sec-fetch-site': site })), null, site);
  }
});

test('Sec-Fetch-Site cross-site, same-site or unknown is rejected with 403', () => {
  for (const site of ['cross-site', 'same-site', 'Cross-Site', 'something-else']) {
    const refused = rejectCrossSiteRequest(req({ host: HOST, 'sec-fetch-site': site, 'content-type': 'application/json' }));
    assert.equal(refused?.status, 403, site);
  }
});

test('Sec-Fetch-Site same-origin passes even when Host differs from Origin (proxy rewrites Host)', () => {
  const request = req({
    host: 'internal-upstream:3000',
    origin: 'https://board.example.com',
    'sec-fetch-site': 'same-origin',
  });
  assert.equal(rejectCrossSiteRequest(request), null);
});

test('Sec-Fetch-Site same-site is rejected even when Origin matches Host', () => {
  const refused = rejectCrossSiteRequest(req({ host: HOST, origin: `http://${HOST}`, 'sec-fetch-site': 'same-site' }));
  assert.equal(refused?.status, 403);
});

// --- rejectCrossSiteRequest: Origin fallback when Sec-Fetch-Site is absent ---

test('Origin matching Host passes', () => {
  assert.equal(rejectCrossSiteRequest(req({ host: HOST, origin: `http://${HOST}` })), null);
  assert.equal(rejectCrossSiteRequest(req({ host: HOST.toUpperCase(), origin: `HTTP://${HOST}` })), null, 'case-insensitive');
});

test('Origin whose host differs from Host is rejected with 403', () => {
  for (const origin of ['http://evil.example', 'http://127.0.0.1:3022', 'http://localhost:3021']) {
    const refused = rejectCrossSiteRequest(req({ host: HOST, origin }));
    assert.equal(refused?.status, 403, origin);
  }
  assert.equal(rejectCrossSiteRequest(req({ origin: `http://${HOST}` }))?.status, 403, 'Origin with no Host');
});

test('Origin null or unparseable is rejected with 403', () => {
  for (const origin of ['null', 'not a url', '']) {
    assert.equal(rejectCrossSiteRequest(req({ host: HOST, origin }))?.status, 403, JSON.stringify(origin));
  }
});

test('X-Forwarded-Host (first value) is used as the request host', () => {
  const match = req(
    { host: 'internal-upstream:3000', 'x-forwarded-host': ' Board.Example.com , other.example', origin: 'https://board.example.com' },
    '{}',
    'https://internal-upstream:3000/api/dispatch-attempts/retention',
  );
  assert.equal(rejectCrossSiteRequest(match), null);

  const mismatch = req(
    { host: 'board.example.com', 'x-forwarded-host': 'other.example', origin: 'https://board.example.com' },
    '{}',
    'https://board.example.com/api/dispatch-attempts/retention',
  );
  assert.equal(rejectCrossSiteRequest(mismatch)?.status, 403);
});

test('default ports are normalised on both sides', () => {
  const https443 = req({ host: 'x.example:443', origin: 'https://x.example' }, '{}', 'https://x.example/api/dispatch-attempts/retention');
  assert.equal(rejectCrossSiteRequest(https443), null, 'Host x:443 vs Origin https://x');

  const http80 = req({ host: 'x.example', origin: 'http://x.example:80' }, '{}', 'http://x.example/api/dispatch-attempts/retention');
  assert.equal(rejectCrossSiteRequest(http80), null, 'Host x vs Origin http://x:80');

  const forwardedProto = req({ host: 'x.example:443', origin: 'https://x.example', 'x-forwarded-proto': 'https' }, '{}', 'http://x.example:443/api/dispatch-attempts/retention');
  assert.equal(rejectCrossSiteRequest(forwardedProto), null, 'X-Forwarded-Proto https with Host x:443');

  const wrongDefault = req({ host: 'x.example:80', origin: 'https://x.example' }, '{}', 'https://x.example/api/dispatch-attempts/retention');
  assert.equal(rejectCrossSiteRequest(wrongDefault)?.status, 403, ':80 is not the https default');
});

test('Origin with a different scheme is rejected with 403', () => {
  const httpsOriginHttpRequest = req({ host: HOST, origin: `https://${HOST}` });
  assert.equal(rejectCrossSiteRequest(httpsOriginHttpRequest)?.status, 403, 'https Origin, http request.url');

  const httpOriginForwardedHttps = req({ host: 'x.example', origin: 'http://x.example', 'x-forwarded-proto': 'https, http' }, '{}', 'http://x.example/api/dispatch-attempts/retention');
  assert.equal(rejectCrossSiteRequest(httpOriginForwardedHttps)?.status, 403, 'http Origin, X-Forwarded-Proto https');

  const forwardedMatch = req({ host: 'x.example', origin: 'https://x.example', 'x-forwarded-proto': 'https' }, '{}', 'http://x.example/api/dispatch-attempts/retention');
  assert.equal(rejectCrossSiteRequest(forwardedMatch), null, 'X-Forwarded-Proto overrides request.url');
});

test('request with neither Origin nor Sec-Fetch-Site passes', () => {
  assert.equal(rejectCrossSiteRequest(req({ host: HOST })), null);
});

// --- readGuardedJsonBody ---

test('non-browser request is not checked for Content-Type', async () => {
  for (const headers of [{}, { 'content-type': 'application/x-www-form-urlencoded' }, { 'content-type': 'text/plain' }] as Record<string, string>[]) {
    const parsed = await readGuardedJsonBody(req({ host: HOST, ...headers }));
    assert.deepEqual(parsed, { ok: true, body: { dry_run: false } }, JSON.stringify(headers));
  }
  assert.deepEqual(await readGuardedJsonBody(req({ host: HOST }, null)), { ok: true, body: {} }, 'no body');
  assert.deepEqual(await readGuardedJsonBody(req({ host: HOST }, 'dry_run=false')), { ok: true, body: {} }, 'unparseable body');
});

test('browser request with JSON Content-Type is parsed', async () => {
  const parsed = await readGuardedJsonBody(req({ host: HOST, origin: `http://${HOST}`, 'content-type': 'application/json; charset=utf-8' }));
  assert.deepEqual(parsed, { ok: true, body: { dry_run: false } });
});

test('browser request with empty body and no Content-Type is read as {}', async () => {
  for (const body of [null, '']) {
    const parsed = await readGuardedJsonBody(req({ host: HOST, 'sec-fetch-site': 'same-origin' }, body));
    assert.deepEqual(parsed, { ok: true, body: {} }, JSON.stringify(body));
  }
});

test('browser request with non-empty body that is not JSON is rejected with 415', async () => {
  const cases: Array<[Record<string, string>, string | null]> = [
    [{ 'content-type': 'text/plain' }, '{"dry_run":false}'],
    [{ 'content-type': 'application/x-www-form-urlencoded' }, 'dry_run=false'],
    [{ 'content-type': 'multipart/form-data; boundary=x' }, '--x--'],
    [{}, '{"dry_run":false}'],
    [{ 'content-type': 'text/plain' }, null],
  ];
  for (const [headers, body] of cases) {
    const parsed = await readGuardedJsonBody(req({ host: HOST, origin: `http://${HOST}`, ...headers }, body));
    assert.equal(parsed.ok, false, JSON.stringify([headers, body]));
    if (!parsed.ok) assert.equal(parsed.response.status, 415);
  }
});

// --- retention route ---

test('retention route refuses cross-site and browser text/plain POSTs without deleting', async () => {
  seedOldAttempt();
  const crossSite = await POST(req({ host: HOST, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' }));
  assert.equal(crossSite.status, 403);
  const textPlain = await POST(req({ host: HOST, origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain' }));
  assert.equal(textPlain.status, 415);
  assert.equal(attemptCount(), 1);
});

test('retention route dry-runs a browser POST with empty body and no Content-Type', async () => {
  seedOldAttempt();
  const response = await POST(req({ host: HOST, origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' }, null));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.dry_run, true);
  assert.equal(body.deleted, 0);
  assert.equal(attemptCount(), 1);
});

test('retention route keeps dry run as the default for allowed requests', async () => {
  seedOldAttempt();
  const dryRun = await POST(req({ host: HOST, origin: `http://${HOST}`, 'content-type': 'application/json' }, '{}'));
  assert.equal(dryRun.status, 200);
  const dryBody = await dryRun.json();
  assert.equal(dryBody.dry_run, true);
  assert.equal(dryBody.deleted, 0);
  assert.equal(attemptCount(), 1);
});

test('retention route still prunes for a curl-style POST with no Content-Type', async () => {
  seedOldAttempt();
  const prune = await POST(req({ host: HOST }, '{"dry_run":false}'));
  assert.equal(prune.status, 200);
  const pruneBody = await prune.json();
  assert.equal(pruneBody.dry_run, false);
  assert.equal(pruneBody.deleted, 1);
  assert.equal(attemptCount(), 0);
});
