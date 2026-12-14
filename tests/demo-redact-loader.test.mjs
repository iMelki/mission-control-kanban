import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const redactDemoStrings = require('../scripts/demo/redact-loader.cjs');

test('redact-loader strips operator-specific strings from demo bundle sources', () => {
  const sample = [
    'See https://github.com/iMelki/projects-ops/issues/6',
    'Repo iMelki/mission-control',
    'Project projects-ops rollout',
    'URL http://localhost:3000',
    'Example e.g., Assistants',
    'Owner iMelki',
  ].join('\n');

  const out = redactDemoStrings(sample);
  assert.equal(out.includes('iMelki'), false, 'iMelki handle must be redacted');
  assert.equal(out.includes('projects-ops rollout'), false, 'projects-ops rollout must be redacted');
  assert.equal(out.includes('http://localhost:3000'), false, 'localhost:3000 must be redacted');
  assert.equal(out.includes('e.g., Assistants'), false, 'Assistants example must be redacted');
  assert.ok(out.includes('https://github.com/owner/repo/issues/123'));
  assert.ok(out.includes('owner/repo'));
});
