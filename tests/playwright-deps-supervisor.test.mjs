import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function resolvePython3() {
  const candidates = [process.env.PYTHON, "python3", "python"].filter(Boolean);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--version"], {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    });
    const output = `${probe.stdout ?? ""}${probe.stderr ?? ""}`;
    if (probe.status === 0 && /^Python 3\./m.test(output)) {
      return candidate;
    }
  }
  return null;
}

test("install-playwright-deps Python unit tests pass", () => {
  const python = resolvePython3();
  assert.ok(python, "Python 3 executable is required to run install-playwright-deps tests");

  const result = spawnSync(
    python,
    ["-B", "-m", "unittest", "tests/test_install_playwright_deps.py", "-v"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(
    result.status,
    0,
    `Python unittest failed (status=${result.status}):\n${result.stdout}\n${result.stderr}`,
  );
});

test("runtime-regression workflow delegates Playwright deps install to Python supervisor", () => {
  const workflow = fs.readFileSync(
    path.join(repoRoot, ".github", "workflows", "runtime-regression.yml"),
    "utf8",
  );
  const matches = workflow.match(/python3 scripts\/ci\/install-playwright-deps\.py/g) ?? [];
  assert.equal(
    matches.length,
    2,
    "expected both runtime-regression and design-drift jobs to call scripts/ci/install-playwright-deps.py",
  );
  assert.doesNotMatch(workflow, /setsid --wait/);
  assert.doesNotMatch(workflow, /pgid_file/);
});

test("CI workflow runs Playwright deps supervisor integration tests on ubuntu-24.04", () => {
  const ci = fs.readFileSync(
    path.join(repoRoot, ".github", "workflows", "ci.yml"),
    "utf8",
  );
  assert.match(ci, /playwright-deps-supervisor:/);
  assert.match(ci, /runs-on:\s*ubuntu-24\.04/);
  assert.match(ci, /tests\/test_install_playwright_deps\.py|test_\*\.py/);
});
