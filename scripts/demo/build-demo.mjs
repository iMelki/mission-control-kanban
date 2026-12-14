#!/usr/bin/env node
// Builds the static, backend-free demo into out-demo/ (see next.config.mjs).
// Cross-platform: sets NEXT_PUBLIC_DEMO_MODE=1 without a shell.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const nextBin = require.resolve('next/dist/bin/next');

rmSync(path.join(root, 'out-demo'), { recursive: true, force: true });

const result = spawnSync(process.execPath, [nextBin, 'build', '--webpack'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, NEXT_PUBLIC_DEMO_MODE: '1', NEXT_TELEMETRY_DISABLED: '1' },
});

if ((result.status ?? 1) !== 0) {
  process.exit(result.status ?? 1);
}

// Post-build scan: fail if out-demo/ contains operator-specific strings.
import { readdirSync, readFileSync, statSync } from 'node:fs';
const FORBIDDEN_PATTERNS = [
  /iMelki/i,
  /C:\\\\?Users\\\\?[A-Za-z0-9._-]+/i,
  /\/Users\/[A-Za-z0-9._-]+/,
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
];
const TEXT_EXTS = new Set(['.html', '.js', '.css', '.json', '.txt', '.svg', '.xml']);
function scanDir(dir) {
  const hits = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      hits.push(...scanDir(full));
    } else if (TEXT_EXTS.has(path.extname(entry).toLowerCase())) {
      const content = readFileSync(full, 'utf8');
      for (const re of FORBIDDEN_PATTERNS) {
        if (re.test(content)) {
          hits.push(`${path.relative(root, full)} matched ${re}`);
        }
      }
    }
  }
  return hits;
}
const leaks = scanDir(path.join(root, 'out-demo'));
if (leaks.length > 0) {
  console.error('Demo build leaked operator-specific strings:\n' + leaks.join('\n'));
  process.exit(1);
}
process.exit(0);
