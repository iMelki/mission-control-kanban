import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mck-same-origin-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'mission-control-test.db');
process.env.MISSION_CONTROL_URL = 'http://127.0.0.1:3021';

let rejectCrossSiteRequest: typeof import('../src/lib/same-origin-guard').rejectCrossSiteRequest;
let requireJsonContentType: typeof import('../src/lib/same-origin-guard').requireJsonContentType;
let POST: typeof import('../src/app/api/dispatch-attempts/retention/route').POST;
let closeDb: typeof import('../src/lib/db').closeDb;
let queryOne: typeof import('../src/lib/db').queryOne;
let run: typeof import('../src/lib/db').run;

const HOST = '127.0.0.1:3021';
const URL_BASE = `http://${HOST}/api/dispatch-attempts/retention`;

function req(headers: Record<string, string>, body = '{"dry_run":false}') {
  return new Request(URL_BASE, { method: 'POST', headers, body });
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
  requireJsonContentType = guard.requireJsonContentType;
  POST = route.POST;
  closeDb = dbModule.closeDb;
  queryOne = dbModule.queryOne;
  run = dbModule.run;
});

test.after(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('same-origin JSON request passes both checks', () => {
  const request = req({
    host: HOST,
    origin: `http://${HOST}`,
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json; charset=utf-8',
  });
  assert.equal(rejectCrossSiteRequest(request), null);
  assert.equal(requireJsonContentType(request), null);
});

test('Sec-Fetch-Site cross-site or same-site is rejected with 403', () => {
  for (const site of ['cross-site', 'same-site', 'Cross-Site']) {
    const refused = rejectCrossSiteRequest(req({ host: HOST, 'sec-fetch-site': site, 'content-type': 'application/json' }));
    assert.equal(refused?.status, 403, site);
  }
  assert.equal(rejectCrossSiteRequest(req({ host: HOST, 'sec-fetch-site': 'none' })), null);
});

test('Origin whose host differs from Host is rejected with 403', () => {
  for (const origin of ['http://evil.example', `http://127.0.0.1:3022`, 'http://localhost:3021', 'null', 'not a url']) {
    const refused = rejectCrossSiteRequest(req({ host: HOST, origin, 'content-type': 'application/json' }));
    assert.equal(refused?.status, 403, origin);
  }
  assert.equal(rejectCrossSiteRequest(req({ origin: `http://${HOST}` }))?.status, 403, 'Origin with no Host');
});

test('request with neither Origin nor Sec-Fetch-Site passes', () => {
  assert.equal(rejectCrossSiteRequest(req({ host: HOST, 'content-type': 'application/json' })), null);
});

test('non-JSON Content-Type is rejected with 415', () => {
  for (const headers of [{ 'content-type': 'text/plain' }, { 'content-type': 'application/x-www-form-urlencoded' }, {}] as Record<string, string>[]) {
    assert.equal(requireJsonContentType(req({ host: HOST, ...headers }))?.status, 415, JSON.stringify(headers));
  }
});

test('retention route refuses cross-site and text/plain POSTs without deleting', async () => {
  seedOldAttempt();
  const crossSite = await POST(req({ host: HOST, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' }));
  assert.equal(crossSite.status, 403);
  const textPlain = await POST(req({ host: HOST, 'content-type': 'text/plain' }));
  assert.equal(textPlain.status, 415);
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

  const prune = await POST(req({ host: HOST, 'content-type': 'application/json' }));
  assert.equal(prune.status, 200);
  const pruneBody = await prune.json();
  assert.equal(pruneBody.dry_run, false);
  assert.equal(pruneBody.deleted, 1);
  assert.equal(attemptCount(), 0);
});
