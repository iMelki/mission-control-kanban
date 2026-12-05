import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildGitHubImportPreviewResponse,
  buildTaskRefreshPlanFromGitHubPreview,
  buildTaskRefreshUpdateFromGitHubPreview,
  mergeGitHubSourceFromUpstream,
} from '../src/lib/github-task-import';
import {
  GITHUB_PROJECT_WORKSPACE_MAPPINGS,
  normalizeGitHubProjectStatus,
  reconcileGitHubProjectStatus,
} from '../src/lib/github-project-sync';
import { GENERIC_SYNC_PLACEHOLDER_STRINGS, LOCAL_ONLY_DISPATCH_FIELDS_ON_REFRESH, isGenericSyncPlaceholder, mergeDispatchMetadataFromUpstream, normalizeDispatchMetadata, parseDispatchMetadata, requiresDispatchContractBeforeWorkStarts, serializeDispatchMetadata, stripGenericSyncPlaceholders, summarizeDispatchContract, validateDispatchMetadata } from '../src/lib/dispatch-contract';
import {
  buildWritebackActivityMessage,
  planGitHubWriteback,
  type GitHubWritebackTaskSnapshot,
} from '../src/lib/github-writeback';
import { buildGitHubDiagnosticsPayload, buildMissingTokenDiagnostics } from '../src/lib/github-diagnostics';
import {
  getMckN8nSyncHistoryLimit,
  normalizeMckN8nSyncPayload,
  shouldNotifyMckN8nSyncAlert,
} from '../src/lib/n8n-sync-status';
import { presentMckN8nSyncRun } from '../src/lib/n8n-sync-presentation';
import {
  LOCAL_CONTROL_SURFACES,
  mapGitHubDiagnosticsToHealth,
  mapN8nSyncStatusToHealth,
  mapOpenClawStatusToHealth,
} from '../src/lib/local-control-panel';

test('GitHub diagnostics treats missing tokens as blocked', () => {
  const payload = buildMissingTokenDiagnostics();

  assert.equal(payload.status, 'missing_token');
  assert.equal(payload.authenticated, false);
  assert.equal(payload.issue_read_available, false);
  assert.equal(payload.project_read_available, false);
});

test('n8n sync presentation distinguishes warning review from errors and success', () => {
  assert.deepEqual(presentMckN8nSyncRun({ ok: true, alert_level: 'ok' }), {
    state: 'ok',
    label: 'OK',
    showMessage: false,
  });
  assert.deepEqual(presentMckN8nSyncRun({ ok: true, alert_level: 'warning' }), {
    state: 'warning',
    label: 'Review needed',
    showMessage: true,
  });
  assert.deepEqual(presentMckN8nSyncRun({ ok: true, alert_level: 'unknown' }), {
    state: 'warning',
    label: 'Review needed',
    showMessage: true,
  });
  assert.deepEqual(presentMckN8nSyncRun({ ok: false, alert_level: 'warning' }), {
    state: 'error',
    label: 'Attention needed',
    showMessage: true,
  });
});

test('Local Control surface list keeps launch-only cards separate from MCK diagnostics', () => {
  const surfaces = new Map(LOCAL_CONTROL_SURFACES.map((surface) => [surface.id, surface]));

  assert.equal(surfaces.get('mck-assistants')?.href, '/workspace/assistants');
  assert.equal(surfaces.get('managed-sync-route')?.displayUrl, '3021 / mck.host:3021');
  assert.equal(surfaces.get('mission-control')?.href, 'http://127.0.0.1:3001');
  assert.equal(surfaces.get('command-center')?.href, 'http://127.0.0.1:3088');
  assert.equal(surfaces.get('memsys-console')?.href, 'http://127.0.0.1:5111');
  assert.equal(surfaces.get('hermes-native')?.href, 'http://127.0.0.1:9119');
  assert.equal(surfaces.get('n8n-local')?.href, 'http://127.0.0.1:5678');

  for (const surface of LOCAL_CONTROL_SURFACES) {
    assert.ok(!/start|stop|restart|kill|railway/i.test(`${surface.name} ${surface.description} ${surface.href}`));
  }
});

test('Local Control health mapping degrades GitHub, OpenClaw, and n8n states safely', () => {
  assert.deepEqual(mapGitHubDiagnosticsToHealth({ status: 'ok', viewer_login: 'iMelki' }), {
    state: 'ok',
    label: 'Ready',
    detail: 'Authenticated as @iMelki',
  });

  assert.equal(mapGitHubDiagnosticsToHealth({ status: 'limited', message: 'Project reads failed' }).state, 'limited');
  assert.equal(mapGitHubDiagnosticsToHealth({ status: 'missing_token', message: 'Missing token' }).state, 'attention');

  assert.deepEqual(mapOpenClawStatusToHealth({ connected: true, sessions_count: 2 }), {
    state: 'ok',
    label: 'Connected',
    detail: '2 sessions visible',
  });
  assert.equal(mapOpenClawStatusToHealth({ connected: true, error: 'List failed' }).state, 'limited');
  assert.equal(mapOpenClawStatusToHealth({ connected: false, error: 'Gateway down' }).state, 'attention');

  assert.equal(mapN8nSyncStatusToHealth({ latest: null }).state, 'unknown');
  assert.equal(mapN8nSyncStatusToHealth({ latest: { ok: true, alert_level: 'ok', summary: { updated: 4, errors: 0 } } }).state, 'ok');
  assert.equal(mapN8nSyncStatusToHealth({ latest: { ok: true, alert_level: 'warning', summary: { updated: 4 } } }).state, 'limited');
  assert.equal(mapN8nSyncStatusToHealth({ latest: { ok: false, alert_level: 'error', summary: { updated: 4, errors: 1 } } }).state, 'attention');
});

test('GitHub Project workspace mappings cover the operator boards without duplicating source of truth', () => {
  const mappings = new Map(GITHUB_PROJECT_WORKSPACE_MAPPINGS.map((mapping) => [mapping.slug, mapping]));

  assert.equal(mappings.get('assistants')?.github_project_number, 13);
  assert.equal(mappings.get('memsys')?.github_project_number, 12);
  assert.equal(mappings.get('content-factory')?.github_project_number, 14);
  assert.equal(mappings.get('asimtop')?.github_project_number, 8);
  assert.equal(mappings.get('asimtop')?.github_project_title, 'Asimtop Trading Automation');
  assert.equal(mappings.get('asimtop')?.github_project_auto_refresh, false);
  assert.equal(mappings.get('frontend-revenue')?.github_project_number, 15);
  assert.equal(mappings.get('frontend-revenue')?.github_project_title, 'Frontend Revenue Program 2026');
  assert.equal(mappings.get('frontend-revenue')?.github_project_auto_refresh, false);

  // Workspaces added after the original seed start with auto-refresh off so a
  // manual sync has to prove the mapping before scheduled sync touches them.
  const manualSyncSlugs = new Set(['asimtop', 'frontend-revenue']);

  for (const mapping of GITHUB_PROJECT_WORKSPACE_MAPPINGS) {
    assert.equal(mapping.github_project_owner, 'iMelki');
    assert.equal(mapping.github_project_auto_refresh, !manualSyncSlugs.has(mapping.slug));
    assert.match(mapping.description, /mapped to GitHub Project/i);
    assert.equal(
      mapping.github_project_url,
      `https://github.com/users/${mapping.github_project_owner}/projects/${mapping.github_project_number}`
    );
  }

  const projectNumbers = GITHUB_PROJECT_WORKSPACE_MAPPINGS.map((mapping) => mapping.github_project_number);
  assert.equal(new Set(projectNumbers).size, projectNumbers.length, 'each mapping owns a distinct GitHub Project');
});

test('GitHub Project status mapping reconciles upstream Done without inventing a Blocked column', () => {
  assert.equal(normalizeGitHubProjectStatus('Ready for Agent'), 'ready');
  assert.equal(normalizeGitHubProjectStatus('Review'), 'review');
  assert.equal(normalizeGitHubProjectStatus('Blocked'), 'blocked');
  assert.equal(normalizeGitHubProjectStatus('Done'), 'done');

  const mainMerge = [{ kind: 'merged_pr' as const, base_ref: 'main', merged: true }];
  assert.deepEqual(
    reconcileGitHubProjectStatus({ currentStatus: 'inbox', issueClosed: true, projectStatus: 'Ready', evidence: mainMerge }),
    {
      upstream_status: 'done',
      local_status: 'done',
      reason: 'GitHub issue is closed with evidence (merged PR into main or a closing comment naming what shipped), so the local MCK task should be Done.',
    }
  );

  assert.equal(
    reconcileGitHubProjectStatus({ currentStatus: 'review', projectStatus: 'Done', evidence: mainMerge }).local_status,
    'done'
  );
  assert.equal(
    reconcileGitHubProjectStatus({ currentStatus: 'in_progress', projectStatus: 'Review', evidence: mainMerge }).local_status,
    'review'
  );
  assert.equal(
    reconcileGitHubProjectStatus({ currentStatus: 'planning', projectStatus: 'Ready' }).local_status,
    'inbox'
  );
  assert.equal(
    reconcileGitHubProjectStatus({ currentStatus: 'in_progress', projectStatus: 'Ready' }).local_status,
    undefined
  );
  assert.match(
    reconcileGitHubProjectStatus({ currentStatus: 'in_progress', projectStatus: 'Blocked' }).drift_warning ?? '',
    /no first-class MCK column/i
  );

  const closedInbox = reconcileGitHubProjectStatus({ currentStatus: 'inbox', issueClosed: true, projectStatus: 'Inbox' });
  assert.equal(closedInbox.local_status, undefined);
  assert.equal(closedInbox.auto_resolvable, true);
  assert.equal(closedInbox.drift_warning, undefined);
  assert.equal(closedInbox.needs_evidence, undefined);
  assert.equal(closedInbox.reason, 'GitHub issue closed, card in Inbox; the card can be moved to Done.');

  const closedBlocked = reconcileGitHubProjectStatus({ currentStatus: 'inbox', issueClosed: true, projectStatus: 'Blocked' });
  assert.match(closedBlocked.drift_warning ?? '', /no first-class MCK column/i);
  assert.equal(closedBlocked.needs_evidence, true);
  assert.equal(closedBlocked.auto_resolvable, undefined);
});

test('MCK n8n sync payload normalization records alert state and run scope', () => {
  const normalized = normalizeMckN8nSyncPayload(
    {
      ok: false,
      dryRun: false,
      receivedAt: '2026-06-10T07:00:00.000Z',
      mode: 'local-mck-sync',
      baseUrl: 'http://mck.host:3021',
      workspaces: ['assistants', 'memsys'],
      summary: {
        scanned_items: 90,
        updated: 10,
        errors: 1,
      },
      alert: {
        level: 'error',
        message: 'MCK sync returned 1 error.',
      },
      results: [
        { workspace: 'assistants', ok: true },
        { workspace: 'memsys', ok: false },
      ],
    },
    new Date('2026-06-10T07:00:01.000Z')
  );

  assert.equal(normalized.dry_run, false);
  assert.equal(normalized.ok, false);
  assert.equal(normalized.alert_level, 'error');
  assert.equal(normalized.alert_message, 'MCK sync returned 1 error.');
  assert.deepEqual(normalized.workspaces, ['assistants', 'memsys']);
  assert.equal(normalized.received_at, '2026-06-10T07:00:00.000Z');
});

test('MCK scheduled sync surfaces upstream drift instead of recording a clean run (#134)', () => {
  const normalized = normalizeMckN8nSyncPayload(
    {
      ok: true,
      dryRun: false,
      mode: 'local-mck-sync',
      workspaces: ['assistants'],
      summary: {
        scanned_items: 90,
        updated: 3,
        errors: 0,
        status_reconciled: 2,
        upstream_drift_warnings: 9,
      },
      alert: { level: 'ok' },
    },
    new Date('2026-08-05T07:00:00.000Z')
  );

  // Drift downgrades the alert level; the run itself still succeeded.
  assert.equal(normalized.ok, true);
  assert.equal(normalized.alert_level, 'warning');
  assert.match(normalized.alert_message, /2 status reconciled/);
  assert.match(normalized.alert_message, /9 upstream drift warnings/);
  // Drift is divergence, not failure: the alert webhook must not fire.
  assert.equal(
    shouldNotifyMckN8nSyncAlert({ ok: normalized.ok, alert_level: normalized.alert_level }),
    false
  );

  // A drift-free clean run still records alert_level 'ok'.
  assert.equal(
    normalizeMckN8nSyncPayload({ ok: true, summary: { updated: 4, errors: 0 } }).alert_level,
    'ok'
  );

  // Drift never softens an error-level run.
  assert.equal(
    normalizeMckN8nSyncPayload({
      ok: false,
      summary: { errors: 2, upstream_drift_warnings: 1 },
      alert: { level: 'error', message: 'MCK sync returned 2 errors.' },
    }).alert_level,
    'error'
  );

  // Historical rows recorded before this fix (alert_level 'ok' with drift in the
  // stored summary) still degrade the Local Control panel.
  const health = mapN8nSyncStatusToHealth({
    latest: {
      ok: true,
      alert_level: 'ok',
      summary: { updated: 3, status_reconciled: 2, upstream_drift_warnings: 9 },
    },
  });
  assert.equal(health.state, 'limited');
  assert.match(health.detail, /9 upstream drift warnings/);
});

test('MCK n8n sync history limit stays configurable and bounded', () => {
  const previousLimit = process.env.MCK_N8N_SYNC_HISTORY_LIMIT;

  try {
    process.env.MCK_N8N_SYNC_HISTORY_LIMIT = '12';
    assert.equal(getMckN8nSyncHistoryLimit(), 12);

    process.env.MCK_N8N_SYNC_HISTORY_LIMIT = '9999';
    assert.equal(getMckN8nSyncHistoryLimit(), 500);

    process.env.MCK_N8N_SYNC_HISTORY_LIMIT = '0';
    assert.equal(getMckN8nSyncHistoryLimit(), 1);

    process.env.MCK_N8N_SYNC_HISTORY_LIMIT = 'not-a-number';
    assert.equal(getMckN8nSyncHistoryLimit(), 100);
  } finally {
    if (previousLimit === undefined) {
      delete process.env.MCK_N8N_SYNC_HISTORY_LIMIT;
    } else {
      process.env.MCK_N8N_SYNC_HISTORY_LIMIT = previousLimit;
    }
  }
});

test('MCK n8n sync alerts notify only on failed or error-level runs', () => {
  assert.equal(shouldNotifyMckN8nSyncAlert({ ok: true, alert_level: 'ok' }), false);
  assert.equal(shouldNotifyMckN8nSyncAlert({ ok: true, alert_level: 'warning' }), false);
  assert.equal(shouldNotifyMckN8nSyncAlert({ ok: false, alert_level: 'warning' }), true);
  assert.equal(shouldNotifyMckN8nSyncAlert({ ok: true, alert_level: 'error' }), true);
});

test('GitHub diagnostics reports limited when Project field reads need read:project', () => {
  const payload = buildGitHubDiagnosticsPayload({
    tokenSource: 'GH_GENERAL_TOKEN',
    viewerLogin: 'iMelki',
    projectReadAvailable: false,
    projectCountVisible: null,
    projectProbeError: "The 'id' field requires one of the following scopes: ['read:project']",
  });

  assert.equal(payload.status, 'limited');
  assert.equal(payload.authenticated, true);
  assert.equal(payload.issue_read_available, true);
  assert.equal(payload.project_read_available, false);
  assert.match(payload.message, /Project field reads failed/i);
  assert.match(payload.project_probe_error ?? '', /read:project/);
});

test('GitHub import preview builds source identity and dispatch-ready preview from a groomed issue', () => {
  const response = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 24,
        title: 'Version Workflow Pack 1 against the local n8n runtime',
        body: [
          '## Goal',
          'Version the workflow pack against the local runtime.',
          '',
          '## Allowed File Scope',
          '- projects-ops/n8n-workflows/**',
          '- projects-ops/scripts/**',
          '',
          '## Acceptance Criteria',
          '- Workflow artifacts are versioned in-repo.',
          '- The local webhook path is trialed successfully.',
          '',
          '## Test Requirements',
          '- Validate workflow JSON locally.',
          '- Trial the local webhook path.',
          '',
          '## Safety Rules',
          '- Do not mutate GitHub in dry-run mode.',
          '',
          '## Rollback / Fallback Plan',
          'Disable the workflow and leave GitHub fields unchanged.',
        ].join('\n'),
        html_url: 'https://github.com/iMelki/projects-ops/issues/24',
        labels: [{ name: 'type:automation' }, { name: 'area:workflow' }],
      },
      repository: {
        full_name: 'iMelki/projects-ops',
        name: 'projects-ops',
        owner: { login: 'iMelki' },
      },
      project_fields: {
        Repo: 'iMelki/projects-ops',
        Project: 'GitHub-native pipeline',
        Readiness: 'Ready for Agent',
        'Review Mode': 'Human Required',
        Risk: 'Medium',
        Priority: 'High',
        Impact: 'workflow automation',
        'Project Item ID': 'PVTI_local_24',
      },
    },
  });

  assert.equal(response.source_identity?.repo_owner, 'iMelki');
  assert.equal(response.source_identity?.repo_name, 'projects-ops');
  assert.equal(response.source_identity?.issue_number, 24);
  assert.equal(response.preview.github_source?.project_item_id, 'PVTI_local_24');
  assert.equal(response.dispatch_ready, true);
  assert.deepEqual(response.dispatch_blockers, []);
  assert.match(response.preview.dispatch_metadata?.rollback_plan ?? '', /Disable the workflow/i);
  assert.deepEqual(response.preview.dispatch_metadata?.allowed_file_scope, [
    'projects-ops/n8n-workflows/**',
    'projects-ops/scripts/**',
  ]);
});

test('GitHub import preview reports duplicate-import blockers when an existing task is linked', () => {
  const response = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 12,
        title: 'Add GitHub import preview and source identity mapping',
        body: '## Goal\nPersist GitHub source identity.',
        html_url: 'https://github.com/iMelki/mission-control-kanban/issues/12',
      },
      repository: {
        full_name: 'iMelki/mission-control-kanban',
        name: 'mission-control-kanban',
        owner: { login: 'iMelki' },
      },
    },
    existingTask: {
      id: 'task-123',
      title: 'Existing imported task',
      status: 'inbox',
      priority: 'normal',
      created_at: '2026-05-15T00:00:00.000Z',
      updated_at: '2026-05-15T00:00:00.000Z',
    },
  });

  assert.equal(response.dispatch_ready, false);
  assert.ok(response.blockers.some((blocker) => blocker.includes('already imported as task task-123')));
  assert.equal(response.existing_task?.id, 'task-123');
});

test('GitHub import preview can normalize required dispatch sections from GitHub Project fields', () => {
  const response = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 31,
        title: 'Backfill operator onboarding in MCK',
        body: '## Goal\nMake the import flow usable for first-time operators.',
        html_url: 'https://github.com/iMelki/mission-control-kanban/issues/31',
      },
      repository: {
        full_name: 'iMelki/mission-control-kanban',
        name: 'mission-control-kanban',
        owner: { login: 'iMelki' },
      },
      project_fields: {
        Repo: 'iMelki/mission-control-kanban',
        Project: 'GitHub-native pipeline',
        Readiness: 'Ready for Agent',
        'Review Mode': 'Human Required',
        Risk: 'Medium',
        Impact: 'operator UX',
        'Project Item ID': 'PVTI_mock_31',
        'Allowed File Scope': 'src/components/**\nsrc/app/api/github/**',
        'Acceptance Criteria': '- Import preview is available in the UI\n- Operators can create a local task from it',
        'Test Requirements': 'npm run test:github-sync\nManual import against localhost',
        'Rollback / Fallback Plan': 'Disable the new modal and keep API routes intact.',
        'Safety Rules': '- Do not write back to GitHub before the operator reviews the plan',
      },
    },
  });

  assert.deepEqual(response.preview.dispatch_metadata?.allowed_file_scope, [
    'src/components/**',
    'src/app/api/github/**',
  ]);
  assert.deepEqual(response.preview.dispatch_metadata?.test_requirements, [
    'npm run test:github-sync',
    'Manual import against localhost',
  ]);
  assert.match(response.preview.dispatch_metadata?.rollback_plan ?? '', /Disable the new modal/i);
  assert.deepEqual(response.preview.dispatch_metadata?.safety_rules, [
    'Do not write back to GitHub before the operator reviews the plan',
  ]);
  assert.equal(response.dispatch_ready, true);
});

test('GitHub import preview treats a generated Allowed File Scope project field as empty', () => {
  const otherwiseValidProjectFields = {
    Repo: 'iMelki/mission-control-kanban',
    Project: 'GitHub-native pipeline',
    Readiness: 'Ready for Agent',
    'Review Mode': 'Human Required',
    Risk: 'Medium',
    Impact: 'operator UX stays specific and non-placeholder',
    'Project Item ID': 'PVTI_mock_scope_placeholder',
    'Acceptance Criteria': '- Import preview is available in the UI\n- Operators can create a local task from it',
    'Test Requirements': 'npm run test:github-sync\nManual import against localhost',
    'Rollback / Fallback Plan': 'Disable the new modal and keep API routes intact.',
    'Safety Rules': '- Do not write back to GitHub before the operator reviews the plan',
  };

  const issue = {
    number: 31,
    title: 'Backfill operator onboarding in MCK',
    body: '## Goal\nMake the import flow usable for first-time operators.',
    html_url: 'https://github.com/iMelki/mission-control-kanban/issues/31',
  };
  const repository = {
    full_name: 'iMelki/mission-control-kanban',
    name: 'mission-control-kanban',
    owner: { login: 'iMelki' },
  };

  const generatedScopes = [
    'Owning repo issue; docs; scripts; and tests named by the task',
    'Owning repo issue, docs, scripts, and tests named by the task.',
    '  OWNING  REPO  ISSUE;  DOCS;  SCRIPTS;  AND  TESTS  NAMED  BY  THE  TASK  ',
  ];

  for (const generatedScope of generatedScopes) {
    const response = buildGitHubImportPreviewResponse({
      request: {
        issue,
        repository,
        project_fields: {
          ...otherwiseValidProjectFields,
          'Allowed File Scope': generatedScope,
        },
      },
    });

    assert.equal(
      response.preview.dispatch_metadata?.allowed_file_scope,
      undefined,
      `generated scope ${JSON.stringify(generatedScope)} must not be stored as real file scope`,
    );
    assert.equal(response.dispatch_ready, false);
    assert.ok(
      response.dispatch_blockers.some((blocker) => /allowed file scope/i.test(blocker)),
      'the unsplit generated scope must be treated as missing, not dispatchable',
    );
    assert.deepEqual(response.preview.dispatch_metadata?.acceptance_criteria, [
      'Import preview is available in the UI',
      'Operators can create a local task from it',
    ]);
  }

  const realDocs = buildGitHubImportPreviewResponse({
    request: {
      issue,
      repository,
      project_fields: {
        ...otherwiseValidProjectFields,
        'Allowed File Scope': 'docs',
      },
    },
  });
  assert.deepEqual(realDocs.preview.dispatch_metadata?.allowed_file_scope, ['docs']);
  assert.equal(realDocs.dispatch_ready, true);
  assert.deepEqual(realDocs.dispatch_blockers, []);
});

const OTHERWISE_VALID_SCOPE_PROJECT_FIELDS = {
  Repo: 'iMelki/mission-control-kanban',
  Project: 'GitHub-native pipeline',
  Readiness: 'Ready for Agent',
  'Review Mode': 'Human Required',
  Risk: 'Medium',
  Impact: 'operator UX stays specific and non-placeholder',
  'Project Item ID': 'PVTI_mock_scope_placeholder',
  'Acceptance Criteria': '- Import preview is available in the UI\n- Operators can create a local task from it',
  'Test Requirements': 'npm run test:github-sync\nManual import against localhost',
  'Rollback / Fallback Plan': 'Disable the new modal and keep API routes intact.',
  'Safety Rules': '- Do not write back to GitHub before the operator reviews the plan',
};

const OTHERWISE_VALID_SCOPE_ISSUE = {
  number: 31,
  title: 'Backfill operator onboarding in MCK',
  body: '## Goal\nMake the import flow usable for first-time operators.',
  html_url: 'https://github.com/iMelki/mission-control-kanban/issues/31',
};

const OTHERWISE_VALID_SCOPE_REPOSITORY = {
  full_name: 'iMelki/mission-control-kanban',
  name: 'mission-control-kanban',
  owner: { login: 'iMelki' },
};

const OTHERWISE_COMPLETE_DISPATCH_CONTRACT = {
  target_repo: 'iMelki/mission-control-kanban',
  project_workstream: 'GitHub-native pipeline',
  acceptance_criteria: ['Import preview is available in the UI', 'Operators can create a local task from it'],
  test_requirements: ['npm run test:github-sync', 'Manual import against localhost'],
  risk_level: 'medium' as const,
  readiness: 'ready_for_agent' as const,
  review_mode: 'human_required' as const,
  impact: 'operator UX stays specific and non-placeholder',
  rollback_plan: 'Disable the new modal and keep API routes intact.',
  safety_rules: ['Do not write back to GitHub before the operator reviews the plan'],
};

function importPreviewForAllowedFileScope(scope: string) {
  return buildGitHubImportPreviewResponse({
    request: {
      issue: OTHERWISE_VALID_SCOPE_ISSUE,
      repository: OTHERWISE_VALID_SCOPE_REPOSITORY,
      project_fields: {
        ...OTHERWISE_VALID_SCOPE_PROJECT_FIELDS,
        'Allowed File Scope': scope,
      },
    },
  });
}

function contractFromAllowedFileScopeString(scope: string) {
  return normalizeDispatchMetadata({
    ...OTHERWISE_COMPLETE_DISPATCH_CONTRACT,
    allowed_file_scope: scope,
  });
}

const GENERATED_SCOPE_VARIANT_CASES = [
  [
    'a comma form with internal spaces or uppercase',
    '  OWNING  REPO  ISSUE,  DOCS,  SCRIPTS,  AND  TESTS  NAMED  BY  THE  TASK.  ',
  ],
  [
    'a comma form without a trailing period',
    'Owning repo issue, docs, scripts, and tests named by the task',
  ],
  [
    'a MemSys form with a trailing period',
    'Owning repo issue; docs; scripts; and tests named by the task.',
  ],
] as const;

for (const [label, scope] of GENERATED_SCOPE_VARIANT_CASES) {
  test(`GitHub import preview treats ${label} as empty and not dispatchable`, () => {
    const response = importPreviewForAllowedFileScope(scope);
    assert.equal(response.preview.dispatch_metadata?.allowed_file_scope, undefined);
    assert.equal(response.dispatch_ready, false);
    assert.ok(response.dispatch_blockers.some((blocker) => /allowed file scope/i.test(blocker)));
  });

  test(`normalizeDispatchMetadata treats ${label} as empty and not dispatchable`, () => {
    const normalized = contractFromAllowedFileScopeString(scope);
    assert.equal(normalized?.allowed_file_scope, undefined);
    const result = validateDispatchMetadata(normalized);
    assert.equal(result.canDispatch, false);
    assert.ok(result.missingFields.includes('allowed file scope'));
  });
}

test('GitHub import preview keeps only src/** from a MemSys scope superstring', () => {
  const response = importPreviewForAllowedFileScope(
    'Owning repo issue; docs; scripts; and tests named by the task; src/**',
  );
  assert.deepEqual(response.preview.dispatch_metadata?.allowed_file_scope, ['src/**']);
  assert.equal(response.dispatch_ready, true);
  assert.deepEqual(response.dispatch_blockers, []);
});

test('normalizeDispatchMetadata keeps only src/** from a MemSys scope superstring', () => {
  const normalized = contractFromAllowedFileScopeString(
    'Owning repo issue; docs; scripts; and tests named by the task; src/**',
  );
  assert.deepEqual(normalized?.allowed_file_scope, ['src/**']);
  assert.equal(validateDispatchMetadata(normalized).canDispatch, true);
});

test('GitHub import preview treats docs/** as a real file scope', () => {
  const response = importPreviewForAllowedFileScope('docs/**');
  assert.deepEqual(response.preview.dispatch_metadata?.allowed_file_scope, ['docs/**']);
  assert.equal(response.dispatch_ready, true);
  assert.deepEqual(response.dispatch_blockers, []);
});

test('normalizeDispatchMetadata treats docs/** as a real file scope', () => {
  const normalized = contractFromAllowedFileScopeString('docs/**');
  assert.deepEqual(normalized?.allowed_file_scope, ['docs/**']);
  assert.equal(validateDispatchMetadata(normalized).canDispatch, true);
});

test('normalizeDispatchMetadata treats an exact MemSys scope string as empty', () => {
  const memsysDefault = 'Owning repo issue; docs; scripts; and tests named by the task';
  const normalized = contractFromAllowedFileScopeString(memsysDefault);
  assert.equal(normalized?.allowed_file_scope, undefined);
  const result = validateDispatchMetadata(normalized);
  assert.equal(result.canDispatch, false);
  assert.ok(result.missingFields.includes('allowed file scope'));

  const rawContract = {
    ...OTHERWISE_COMPLETE_DISPATCH_CONTRACT,
    allowed_file_scope: memsysDefault,
  };
  const parsed = parseDispatchMetadata(rawContract);
  assert.equal(parsed?.allowed_file_scope, undefined);
  assert.equal(validateDispatchMetadata(parsed).canDispatch, false);

  const serialized = serializeDispatchMetadata(rawContract as never);
  assert.ok(serialized);
  const reparsed = JSON.parse(serialized);
  assert.equal(reparsed.allowed_file_scope, undefined);
});

test('GitHub import preview hydrates dispatch metadata from issue body headings', () => {
  const response = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 24,
        title: 'Reconcile Project Done into local MCK Done',
        body: [
          'Project/Workstream: project workspace sync',
          '',
          '## Readiness',
          'Ready for Agent',
          '',
          '## Review Mode',
          'Human Required',
          '',
          '## Risk',
          'Medium',
          '',
          '## Impact',
          'Stops stale active MCK cards when GitHub is already closed or Done.',
          '',
          '## Allowed File Scope',
          '- src/lib/github-project-sync.ts',
          '- src/app/workspace/[slug]/page.tsx',
          '- tests/github-sync.test.ts',
          '',
          '## Acceptance Criteria',
          '- Closed GitHub issues reconcile to local Done.',
          '- Project Done items reconcile to local Done.',
          '',
          '## Test Requirements',
          '- npm run test:github-sync',
          '',
          '## Rollback / Fallback Plan',
          'Disable status reconciliation and keep metadata refresh only.',
          '',
          '## Safety Rules',
          '- Do not write back to GitHub from workspace sync.',
        ].join('\n'),
        html_url: 'https://github.com/iMelki/mission-control-kanban/issues/24',
        labels: [{ name: 'type:automation' }],
      },
      repository: {
        full_name: 'iMelki/mission-control-kanban',
        name: 'mission-control-kanban',
        owner: { login: 'iMelki' },
      },
      project_fields: {
        'Project Item ID': 'PVTI_mock_24',
      },
    },
  });

  assert.equal(response.dispatch_ready, true);
  assert.equal(response.preview.dispatch_metadata?.readiness, 'ready_for_agent');
  assert.equal(response.preview.dispatch_metadata?.review_mode, 'human_required');
  assert.equal(response.preview.dispatch_metadata?.risk_level, 'medium');
  assert.match(response.preview.dispatch_metadata?.impact ?? '', /stale active MCK cards/i);
  assert.deepEqual(response.preview.dispatch_metadata?.allowed_file_scope, [
    'src/lib/github-project-sync.ts',
    'src/app/workspace/[slug]/page.tsx',
    'tests/github-sync.test.ts',
  ]);
});

test('GitHub write-back plan stays bounded and dry-run friendly without live GitHub credentials', async () => {
  const previousGeneralToken = process.env.GH_GENERAL_TOKEN;
  const previousGitHubToken = process.env.GITHUB_TOKEN;
  delete process.env.GH_GENERAL_TOKEN;
  delete process.env.GITHUB_TOKEN;

  const snapshot: GitHubWritebackTaskSnapshot = {
    id: 'task-42',
    title: 'Validate GitHub write-back plan',
    status: 'review',
    assigned_agent_name: 'Codex',
    github_source: {
      repo_owner: 'iMelki',
      repo_name: 'mission-control-kanban',
      issue_number: 13,
      issue_url: 'https://github.com/iMelki/mission-control-kanban/issues/13',
    },
    dispatch_metadata: {
      readiness: 'ready_for_agent',
      review_mode: 'human_required',
    },
    dispatch_blockers: [],
  };

  try {
    const plan = await planGitHubWriteback(snapshot);

    assert.match(plan.signature, /^[a-f0-9]{64}$/);
    assert.match(plan.issue_comment_body, /Mission Control Kanban write-back/);
    assert.match(plan.issue_comment_body, /Status: Review/);
    assert.match(plan.issue_comment_body, /Agent: Codex/);
    assert.equal(plan.project_updates[0]?.field_name, 'Status');
    assert.equal(plan.project_updates[0]?.value, 'Review');
    assert.equal(plan.project_updates[1]?.field_name, 'Agent');
    assert.equal(plan.project_updates[1]?.value, 'Codex');
    assert.ok(plan.warnings.some((warning) => warning.includes('Missing GH_GENERAL_TOKEN or GITHUB_TOKEN')));
    assert.ok(plan.warnings.some((warning) => warning.includes('No GitHub Project item ID')));
  } finally {
    if (previousGeneralToken !== undefined) {
      process.env.GH_GENERAL_TOKEN = previousGeneralToken;
    }

    if (previousGitHubToken !== undefined) {
      process.env.GITHUB_TOKEN = previousGitHubToken;
    }
  }
});

test('GitHub write-back activity messages stay explicit about dry-run versus apply state', () => {
  assert.equal(
    buildWritebackActivityMessage('dry_run', 'planned', 'iMelki/mission-control-kanban#13'),
    'GitHub write-back dry run prepared for iMelki/mission-control-kanban#13'
  );
  assert.equal(
    buildWritebackActivityMessage('apply', 'applied', 'iMelki/mission-control-kanban#13'),
    'GitHub write-back applied to iMelki/mission-control-kanban#13'
  );
});

test('Imported GitHub tasks require a complete dispatch contract before active work statuses', () => {
  assert.equal(requiresDispatchContractBeforeWorkStarts('planning'), false);
  assert.equal(requiresDispatchContractBeforeWorkStarts('inbox'), false);
  assert.equal(requiresDispatchContractBeforeWorkStarts('assigned'), true);
  assert.equal(requiresDispatchContractBeforeWorkStarts('in_progress'), true);
  assert.equal(requiresDispatchContractBeforeWorkStarts('done'), true);
});

test('Dispatch summary distinguishes ready, grooming, and human-only work', () => {
  const ready = summarizeDispatchContract({
    target_repo: 'iMelki/mission-control-kanban',
    project_workstream: 'dispatch-ui',
    allowed_file_scope: ['src/components/**'],
    acceptance_criteria: ['UI shows readiness state'],
    test_requirements: ['npm run test:github-sync'],
    risk_level: 'medium',
    readiness: 'ready_for_agent',
    review_mode: 'human_required',
    impact: 'operator UX',
    rollback_plan: 'Hide the new summary block',
  });

  const grooming = summarizeDispatchContract({
    readiness: 'needs_grooming',
    review_mode: 'human_required',
    risk_level: 'medium',
  });

  const humanOnly = summarizeDispatchContract({
    target_repo: 'iMelki/mission-control-kanban',
    project_workstream: 'dispatch-ui',
    allowed_file_scope: ['src/components/**'],
    acceptance_criteria: ['Human handles the rollout'],
    test_requirements: ['Manual review'],
    risk_level: 'high',
    readiness: 'needs_human',
    review_mode: 'human_required',
    impact: 'operator safety',
    rollback_plan: 'Do not dispatch the task',
  });

  assert.equal(ready.state, 'ready');
  assert.match(ready.headline, /Ready for agent dispatch/i);
  assert.equal(grooming.state, 'needs_grooming');
  assert.match(grooming.headline, /Needs grooming/i);
  assert.equal(humanOnly.state, 'human_only');
  assert.match(humanOnly.headline, /Human-only work/i);
});

test('GitHub refresh patch updates imported task metadata without forcing status churn', () => {
  const patch = buildTaskRefreshUpdateFromGitHubPreview(
    {
      title: 'Old title',
      description: 'Old description',
      priority: 'normal',
      github_source: {
        repo_owner: 'iMelki',
        repo_name: 'projects-ops',
        issue_number: 1,
        issue_url: 'https://github.com/iMelki/projects-ops/issues/1',
      },
      dispatch_metadata: {
        target_repo: 'iMelki/projects-ops',
        project_workstream: 'Old workstream',
      },
    },
    {
      title: 'Refreshed title',
      description: 'Refreshed description',
      priority: 'high',
      status: 'inbox',
      workspace_id: 'default',
      business_id: 'default',
      github_source: {
        repo_owner: 'iMelki',
        repo_name: 'projects-ops',
        issue_number: 1,
        issue_url: 'https://github.com/iMelki/projects-ops/issues/1',
        project_item_id: 'PVTI_refresh_1',
      },
      dispatch_metadata: {
        target_repo: 'iMelki/projects-ops',
        project_workstream: 'GitHub-native pipeline',
        allowed_file_scope: ['projects-ops/docs/**'],
        test_requirements: ['npm run test:github-sync'],
      },
    }
  );

  assert.equal(patch.title, 'Refreshed title');
  assert.equal(patch.description, 'Refreshed description');
  assert.equal(patch.priority, 'high');
  assert.equal(patch.github_source?.project_item_id, 'PVTI_refresh_1');
  // Local-owned (T12) and local once set (T21): sync writes neither.
  assert.equal(patch.dispatch_metadata?.allowed_file_scope, undefined);
  assert.equal(patch.dispatch_metadata?.project_workstream, 'Old workstream');
  assert.equal('status' in patch, false);
});


test('GitHub refresh patch preserves local dispatch contract fields when the issue body omits them', () => {
  const localContract = {
    source_issue_url: 'https://github.com/iMelki/memsys/issues/991',
    target_repo: 'iMelki/memsys',
    project_workstream: 'old-workstream',
    allowed_file_scope: ['src/lib/hindsight.ts', 'tests/hindsight.test.ts'],
    acceptance_criteria: ['Local acceptance criterion stays'],
    test_requirements: ['npm run test:hindsight'],
    risk_level: 'medium' as const,
    readiness: 'ready_for_agent' as const,
    review_mode: 'human_required' as const,
    impact: 'Local impact statement stays after a body-less resync',
    rollback_plan: 'Revert the local dispatch contract commit.',
    safety_rules: ['Do not clear locally authored contract fields'],
  };

  const patch = buildTaskRefreshUpdateFromGitHubPreview(
    {
      title: 'Old title',
      description: 'Old description',
      priority: 'normal',
      github_source: {
        repo_owner: 'iMelki',
        repo_name: 'memsys',
        issue_number: 991,
        issue_url: 'https://github.com/iMelki/memsys/issues/991',
      },
      dispatch_metadata: localContract,
    },
    {
      title: 'Refreshed memsys#991 title',
      description: 'Issue body without contract sections.',
      priority: 'high',
      status: 'inbox',
      workspace_id: 'default',
      business_id: 'default',
      github_source: {
        repo_owner: 'iMelki',
        repo_name: 'memsys',
        issue_number: 991,
        issue_url: 'https://github.com/iMelki/memsys/issues/991',
        project_item_id: 'PVTI_fa3cfe1d',
      },
      dispatch_metadata: {
        source_issue_url: 'https://github.com/iMelki/memsys/issues/991',
        target_repo: 'iMelki/memsys',
        project_workstream: 'updated-workstream',
      },
    }
  );

  assert.equal(patch.title, 'Refreshed memsys#991 title');
  assert.equal(patch.priority, 'high');
  assert.equal(patch.github_source?.project_item_id, 'PVTI_fa3cfe1d');
  assert.equal(patch.dispatch_metadata?.source_issue_url, localContract.source_issue_url);
  assert.equal(patch.dispatch_metadata?.target_repo, 'iMelki/memsys');
  // Local once set: the upstream workstream never replaces it (T21).
  assert.equal(patch.dispatch_metadata?.project_workstream, localContract.project_workstream);
  assert.deepEqual(patch.dispatch_metadata?.allowed_file_scope, localContract.allowed_file_scope);
  assert.deepEqual(patch.dispatch_metadata?.acceptance_criteria, localContract.acceptance_criteria);
  assert.deepEqual(patch.dispatch_metadata?.test_requirements, localContract.test_requirements);
  assert.equal(patch.dispatch_metadata?.rollback_plan, localContract.rollback_plan);
  assert.deepEqual(patch.dispatch_metadata?.safety_rules, localContract.safety_rules);
  assert.equal(patch.dispatch_metadata?.impact, localContract.impact);
  assert.equal(patch.dispatch_metadata?.readiness, 'ready_for_agent');
  assert.equal(patch.dispatch_metadata?.review_mode, 'human_required');
  assert.equal(patch.dispatch_metadata?.risk_level, 'medium');
  assert.equal(validateDispatchMetadata(patch.dispatch_metadata).canDispatch, true);
});

test('GitHub refresh patch applies non-empty upstream contract values and ignores empty ones', () => {
  const merged = mergeDispatchMetadataFromUpstream(
    {
      target_repo: 'iMelki/memsys',
      project_workstream: 'local-stream',
      allowed_file_scope: ['src/local.ts'],
      test_requirements: ['npm test'],
      rollback_plan: 'Revert the local change.',
      readiness: 'ready_for_agent',
    },
    {
      target_repo: 'iMelki/memsys',
      project_workstream: 'upstream-stream',
      allowed_file_scope: ['src/upstream.ts', 'tests/upstream.test.ts'],
      test_requirements: [],
      rollback_plan: '   ',
      impact: 'Upstream impact is non-empty so it is applied',
    }
  );

  // project_workstream is local once set and allowed_file_scope is
  // local-owned (docs/SYNC_FIELD_AUTHORITY.md section 7, T12 and T21).
  assert.equal(merged?.project_workstream, 'local-stream');
  assert.deepEqual(merged?.allowed_file_scope, ['src/local.ts']);
  assert.deepEqual(merged?.test_requirements, ['npm test']);
  assert.equal(merged?.rollback_plan, 'Revert the local change.');
  assert.equal(merged?.readiness, 'ready_for_agent');
  assert.equal(merged?.impact, 'Upstream impact is non-empty so it is applied');
});

test('GitHub refresh keeps allowed_file_scope, safety_rules and review_mode local-only', () => {
  assert.deepEqual(
    [...LOCAL_ONLY_DISPATCH_FIELDS_ON_REFRESH],
    ['allowed_file_scope', 'safety_rules', 'review_mode'],
  );

  const local = {
    target_repo: 'iMelki/memsys',
    project_workstream: 'local-stream',
    allowed_file_scope: ['src/lib/dispatch-contract.ts'],
    acceptance_criteria: ['Local acceptance criterion stays'],
    test_requirements: ['npm run test:github-sync'],
    risk_level: 'high' as const,
    readiness: 'ready_for_agent' as const,
    review_mode: 'human_required' as const,
    impact: 'Local impact stays',
    rollback_plan: 'Revert the local change.',
    safety_rules: ['Do not widen factory allowed paths from GitHub'],
  };

  const before = validateDispatchMetadata(local);
  assert.equal(before.canDispatch, true);

  const overwritten = mergeDispatchMetadataFromUpstream(local, {
    project_workstream: 'upstream-stream',
    allowed_file_scope: ['**/*'],
    safety_rules: ['none'],
    review_mode: 'auto_checks_only',
    impact: 'Upstream impact is applied',
  });

  // project_workstream and target_repo are fill-only (T21); non-empty local survives.
  assert.equal(overwritten?.project_workstream, 'local-stream');
  assert.equal(overwritten?.impact, 'Upstream impact is applied');
  assert.deepEqual(overwritten?.allowed_file_scope, local.allowed_file_scope);
  assert.deepEqual(overwritten?.safety_rules, local.safety_rules);
  assert.equal(overwritten?.review_mode, 'human_required');
  const afterOverwrite = validateDispatchMetadata(overwritten);
  assert.equal(afterOverwrite.canDispatch, true);

  // A missing or placeholder-only local key may still be filled from a repaired body.
  const filled = mergeDispatchMetadataFromUpstream(
    {
      target_repo: 'iMelki/memsys',
      project_workstream: 'local-stream',
      allowed_file_scope: ['Owning repo issue, docs, scripts, and tests named by the task.'],
      acceptance_criteria: ['Local acceptance criterion stays'],
      test_requirements: ['npm run test:github-sync'],
      risk_level: 'high',
      readiness: 'ready_for_agent',
      impact: 'Local impact stays',
      rollback_plan: 'Revert the local change.',
    },
    {
      allowed_file_scope: ['src/lib/dispatch-contract.ts'],
      safety_rules: ['Do not mutate GitHub in this test'],
      review_mode: 'human_required',
    },
  );

  // allowed_file_scope, safety_rules and review_mode are local-owned (T12):
  // sync never writes them, even into an empty or placeholder local value.
  assert.equal(filled?.allowed_file_scope, undefined);
  assert.equal(filled?.safety_rules, undefined);
  assert.equal(filled?.review_mode, undefined);
  const afterFill = validateDispatchMetadata(filled);
  assert.equal(afterFill.canDispatch, false);

  const patch = buildTaskRefreshUpdateFromGitHubPreview(
    {
      title: 'Old title',
      description: 'Old description',
      priority: 'normal',
      github_source: {
        repo_owner: 'iMelki',
        repo_name: 'memsys',
        issue_number: 991,
        issue_url: 'https://github.com/iMelki/memsys/issues/991',
      },
      dispatch_metadata: local,
    },
    {
      title: 'Refreshed memsys#991 title',
      description: 'Issue body with widened sandbox and review controls.',
      priority: 'high',
      status: 'inbox',
      workspace_id: 'default',
      business_id: 'default',
      github_source: {
        repo_owner: 'iMelki',
        repo_name: 'memsys',
        issue_number: 991,
        issue_url: 'https://github.com/iMelki/memsys/issues/991',
        project_item_id: 'PVTI_local_only_controls',
      },
      dispatch_metadata: {
        target_repo: 'iMelki/memsys',
        project_workstream: 'upstream-stream',
        allowed_file_scope: ['**/*'],
        safety_rules: ['none'],
        review_mode: 'auto_checks_only',
      },
    },
  );

  // project_workstream and target_repo are fill-only (T21); non-empty local survives.
  assert.equal(patch.dispatch_metadata?.project_workstream, 'local-stream');
  assert.deepEqual(patch.dispatch_metadata?.allowed_file_scope, local.allowed_file_scope);
  assert.deepEqual(patch.dispatch_metadata?.safety_rules, local.safety_rules);
  assert.equal(patch.dispatch_metadata?.review_mode, 'human_required');
  assert.equal(validateDispatchMetadata(patch.dispatch_metadata).canDispatch, true);
});

test('local docs and scripts file scopes survive an upstream **/* refresh', () => {
  const baseLocal = {
    target_repo: 'iMelki/memsys',
    project_workstream: 'local-stream',
    acceptance_criteria: ['Local acceptance criterion stays'],
    test_requirements: ['npm run test:github-sync'],
    risk_level: 'high' as const,
    readiness: 'ready_for_agent' as const,
    review_mode: 'human_required' as const,
    impact: 'Local impact stays',
    rollback_plan: 'Revert the local change.',
    safety_rules: ['Do not widen factory allowed paths from GitHub'],
  };

  for (const scope of [['docs'], ['scripts']] as const) {
    const local = {
      ...baseLocal,
      allowed_file_scope: [...scope],
    };
    const merged = mergeDispatchMetadataFromUpstream(local, {
      allowed_file_scope: ['**/*'],
    });
    assert.deepEqual(merged?.allowed_file_scope, [...scope]);
    assert.equal(validateDispatchMetadata(merged).canDispatch, true);
  }

  assert.equal(isGenericSyncPlaceholder('docs'), false);
  assert.equal(isGenericSyncPlaceholder('scripts'), false);
});

test('a genuine allowed_file_scope placeholder may still be filled from upstream', () => {
  const genuinePlaceholder = 'Owning repo issue, docs, scripts, and tests named by the task.';
  assert.equal(isGenericSyncPlaceholder(genuinePlaceholder), true);

  const filled = mergeDispatchMetadataFromUpstream(
    {
      target_repo: 'iMelki/memsys',
      project_workstream: 'local-stream',
      allowed_file_scope: [genuinePlaceholder],
      acceptance_criteria: ['Local acceptance criterion stays'],
      test_requirements: ['npm run test:github-sync'],
      risk_level: 'high',
      readiness: 'ready_for_agent',
      review_mode: 'human_required',
      impact: 'Local impact stays',
      rollback_plan: 'Revert the local change.',
    },
    {
      allowed_file_scope: ['**/*'],
    },
  );

  // allowed_file_scope is local-owned (T12): sync never writes it from upstream.
  assert.equal(filled?.allowed_file_scope, undefined);
});

test('the MemSys default allowed_file_scope string is a whole-string placeholder', () => {
  const memsysDefault = 'Owning repo issue; docs; scripts; and tests named by the task';
  assert.equal(GENERIC_SYNC_PLACEHOLDER_STRINGS.includes(memsysDefault), true);
  assert.equal(isGenericSyncPlaceholder(memsysDefault), true);
  assert.equal(isGenericSyncPlaceholder(memsysDefault.toLowerCase()), true);
  assert.equal(isGenericSyncPlaceholder(memsysDefault.toUpperCase()), true);
  assert.equal(
    isGenericSyncPlaceholder('  Owning  repo  issue;  docs;  scripts;  and  tests  named  by  the  task  '),
    true,
  );
  assert.equal(
    isGenericSyncPlaceholder('Owning repo issue;docs;scripts;and tests named by the task'),
    true,
  );
  assert.equal(
    isGenericSyncPlaceholder('Owning repo issue;\u00a0docs; scripts; and tests named by the task'),
    true,
  );
  assert.equal(isGenericSyncPlaceholder('docs'), false);
  assert.deepEqual(
    mergeDispatchMetadataFromUpstream(
      { allowed_file_scope: ['docs'] },
      { allowed_file_scope: ['**/*'] },
    )?.allowed_file_scope,
    ['docs'],
  );

  const filled = mergeDispatchMetadataFromUpstream(
    { allowed_file_scope: [memsysDefault.toUpperCase()] },
    { allowed_file_scope: ['**/*'] },
  );
  // allowed_file_scope is local-owned (T12): sync never writes it from upstream.
  assert.equal(filled?.allowed_file_scope, undefined);
});

test('GitHub refresh patch keeps canDispatch false when a required contract field is missing locally and upstream', () => {
  const incompleteLocal = {
    source_issue_url: 'https://github.com/iMelki/memsys/issues/991',
    target_repo: 'iMelki/memsys',
    project_workstream: 'old-workstream',
    allowed_file_scope: ['src/lib/hindsight.ts'],
    acceptance_criteria: ['Local acceptance criterion stays'],
    test_requirements: ['npm run test:hindsight'],
    risk_level: 'medium' as const,
    readiness: 'ready_for_agent' as const,
    review_mode: 'human_required' as const,
    impact: 'Local impact is present but rollback_plan is not',
  };

  const before = validateDispatchMetadata(incompleteLocal);
  assert.equal(before.canDispatch, false);
  assert.ok(before.missingFields.includes('rollback/fallback plan'));

  const patch = buildTaskRefreshUpdateFromGitHubPreview(
    {
      title: 'Old title',
      description: 'Old description',
      priority: 'normal',
      github_source: {
        repo_owner: 'iMelki',
        repo_name: 'memsys',
        issue_number: 991,
        issue_url: 'https://github.com/iMelki/memsys/issues/991',
      },
      dispatch_metadata: incompleteLocal,
    },
    {
      title: 'Refreshed memsys#991 title',
      description: 'Issue body without contract sections.',
      priority: 'high',
      status: 'inbox',
      workspace_id: 'default',
      business_id: 'default',
      github_source: {
        repo_owner: 'iMelki',
        repo_name: 'memsys',
        issue_number: 991,
        issue_url: 'https://github.com/iMelki/memsys/issues/991',
        project_item_id: 'PVTI_incomplete_contract',
      },
      dispatch_metadata: {
        source_issue_url: 'https://github.com/iMelki/memsys/issues/991',
        target_repo: 'iMelki/memsys',
        project_workstream: 'updated-workstream',
      },
    }
  );

  assert.equal(patch.title, 'Refreshed memsys#991 title');
  assert.equal(patch.dispatch_metadata?.project_workstream, incompleteLocal.project_workstream);
  assert.equal(patch.dispatch_metadata?.rollback_plan, undefined);
  const after = validateDispatchMetadata(patch.dispatch_metadata);
  assert.equal(after.canDispatch, false);
  assert.ok(after.missingFields.includes('rollback/fallback plan'));
});

test('placeholder upstream overwrite refused', () => {
  const localImpact = 'Local impact describes the real operator change.';
  const localScope = ['src/lib/dispatch-contract.ts', 'tests/github-sync.test.ts'];
  const localCriteria = ['Local acceptance criterion stays'];
  const localTests = ['npm run test:github-sync'];
  const localRollback = 'Revert the local dispatch contract commit.';

  const merged = mergeDispatchMetadataFromUpstream(
    {
      target_repo: 'iMelki/memsys',
      project_workstream: 'local-stream',
      allowed_file_scope: localScope,
      acceptance_criteria: localCriteria,
      test_requirements: localTests,
      impact: localImpact,
      rollback_plan: localRollback,
      readiness: 'ready_for_agent',
    },
    {
      allowed_file_scope: ['Owning repo issue, docs, scripts, and tests named by the task.'],
      acceptance_criteria: [
        'Issue is present on the mapped GitHub Project.',
        'Required dispatch fields are populated for MCK import.',
        'Mapped MCK workspace sync imports or updates the local task mirror.',
      ],
      test_requirements: [
        'Run this script in -DryRun mode before broad repair.',
        'Run mapped MCK workspace sync after Project membership repair.',
      ],
      impact: 'Keeps repository work visible in the mapped operator cockpit and MCK sync.',
      rollback_plan: 'Remove the Project item from the mapped board or set Status=Done if this issue should not be visible in MCK.',
    },
  );

  assert.deepEqual(merged?.allowed_file_scope, localScope);
  assert.deepEqual(merged?.acceptance_criteria, localCriteria);
  assert.deepEqual(merged?.test_requirements, localTests);
  assert.equal(merged?.impact, localImpact);
  assert.equal(merged?.rollback_plan, localRollback);
  assert.equal(merged?.project_workstream, 'local-stream');

  // A mixed upstream array drops placeholder items, then applies the rest.
  const mixed = mergeDispatchMetadataFromUpstream(
    { acceptance_criteria: localCriteria },
    {
      acceptance_criteria: [
        '  Issue is present on the mapped GitHub Project.  ',
        'A real upstream criterion is kept',
      ],
    },
  );
  assert.deepEqual(mixed?.acceptance_criteria, ['A real upstream criterion is kept']);

  // Case changes are placeholders after normalization (section 5, rule 6, T15).
  assert.equal(isGenericSyncPlaceholder('issue is present on the mapped GitHub Project.'), true);
  assert.equal(
    isGenericSyncPlaceholder('  Issue is present on the mapped GitHub Project.  '),
    true,
  );
  assert.equal(GENERIC_SYNC_PLACEHOLDER_STRINGS.includes('Issue is present on the mapped GitHub Project.'), true);
});

test('empty upstream keeps local value', () => {
  const local = {
    target_repo: 'iMelki/memsys',
    project_workstream: 'local-stream',
    allowed_file_scope: ['src/local.ts'],
    acceptance_criteria: ['Local criterion'],
    test_requirements: ['npm test'],
    impact: 'Local impact stays',
    rollback_plan: 'Revert the local change.',
    readiness: 'ready_for_agent' as const,
  };

  const merged = mergeDispatchMetadataFromUpstream(local, {
    project_workstream: '   ',
    allowed_file_scope: [],
    acceptance_criteria: ['   '],
    test_requirements: undefined,
    impact: '',
    rollback_plan: ' \n\t ',
  });

  assert.equal(merged?.project_workstream, 'local-stream');
  assert.deepEqual(merged?.allowed_file_scope, ['src/local.ts']);
  assert.deepEqual(merged?.acceptance_criteria, ['Local criterion']);
  assert.deepEqual(merged?.test_requirements, ['npm test']);
  assert.equal(merged?.impact, 'Local impact stays');
  assert.equal(merged?.rollback_plan, 'Revert the local change.');
  assert.equal(merged?.readiness, 'ready_for_agent');
  assert.equal(merged?.target_repo, 'iMelki/memsys');
});

test('placeholder-only field is not dispatchable', () => {
  const otherwiseComplete = {
    target_repo: 'iMelki/memsys',
    project_workstream: 'local-stream',
    allowed_file_scope: ['Owning repo issue, docs, scripts, and tests named by the task.'],
    acceptance_criteria: [
      'Issue is present on the mapped GitHub Project.',
      'Required dispatch fields are populated for MCK import.',
    ],
    test_requirements: ['Run this wrapper in dry-run mode before apply.'],
    risk_level: 'medium' as const,
    readiness: 'ready_for_agent' as const,
    review_mode: 'human_required' as const,
    impact: 'Keeps repository work visible in the mapped operator cockpit and MCK sync.',
    rollback_plan: 'Use the generated rollback manifest to restore prior Project field values or remove newly created Project items.',
  };

  const result = validateDispatchMetadata(otherwiseComplete);
  assert.equal(result.canDispatch, false);
  assert.ok(result.missingFields.includes('allowed file scope'));
  assert.ok(result.missingFields.includes('acceptance criteria'));
  assert.ok(result.missingFields.includes('test requirements'));
  assert.ok(result.missingFields.includes('impact'));
  assert.ok(result.missingFields.includes('rollback/fallback plan'));
  assert.equal(result.missingFields.includes('target repo'), false);
  assert.equal(result.missingFields.includes('project/workstream'), false);

  // A required field with a real item plus a placeholder is still present.
  const mixed = validateDispatchMetadata({
    ...otherwiseComplete,
    allowed_file_scope: [
      'Owning repo issue, docs, scripts, and tests named by the task.',
      'src/lib/dispatch-contract.ts',
    ],
    acceptance_criteria: ['A real acceptance criterion'],
    test_requirements: ['npm run test:github-sync'],
    impact: 'Local impact describes the real operator change.',
    rollback_plan: 'Revert the local dispatch contract commit.',
  });
  assert.equal(mixed.canDispatch, true);
  assert.deepEqual(mixed.missingFields, []);
});

test('partial upstream github_source keeps local subfields', () => {
  const localSource = {
    repo_owner: 'iMelki',
    repo_name: 'memsys',
    issue_number: 991,
    issue_url: 'https://github.com/iMelki/memsys/issues/991',
    project_item_id: 'PVTI_local_kept',
  };

  const merged = mergeGitHubSourceFromUpstream(localSource, {
    repo_owner: 'iMelki',
    repo_name: '',
    issue_number: 0,
    issue_url: '   ',
    project_item_id: 'PVTI_upstream_refresh',
  });

  assert.equal(merged?.repo_owner, 'iMelki');
  assert.equal(merged?.repo_name, 'memsys');
  assert.equal(merged?.issue_number, 991);
  assert.equal(merged?.issue_url, 'https://github.com/iMelki/memsys/issues/991');
  assert.equal(merged?.project_item_id, 'PVTI_upstream_refresh');

  // A placeholder string in an upstream subfield does not wipe the local value.
  const placeholderOwner = mergeGitHubSourceFromUpstream(localSource, {
    repo_owner: 'Issue is present on the mapped GitHub Project.',
    repo_name: 'memsys',
    issue_number: 991,
    issue_url: 'https://github.com/iMelki/memsys/issues/991',
  });
  assert.equal(placeholderOwner?.repo_owner, 'iMelki');
  assert.equal(placeholderOwner?.project_item_id, 'PVTI_local_kept');

  // The refresh helper uses the same subfield merge.
  const patch = buildTaskRefreshUpdateFromGitHubPreview(
    {
      title: 'Old title',
      description: 'Old description',
      priority: 'normal',
      github_source: localSource,
      dispatch_metadata: { target_repo: 'iMelki/memsys' },
    },
    {
      title: 'Refreshed title',
      description: 'Refreshed description',
      priority: 'high',
      status: 'inbox',
      workspace_id: 'default',
      business_id: 'default',
      github_source: {
        repo_owner: 'iMelki',
        repo_name: 'memsys',
        issue_number: 991,
        issue_url: 'https://github.com/iMelki/memsys/issues/991',
        // project_item_id absent: local value must stay
      },
      dispatch_metadata: { target_repo: 'iMelki/memsys' },
    },
  );

  assert.equal(patch.github_source?.project_item_id, 'PVTI_local_kept');
  assert.equal(patch.github_source?.repo_name, 'memsys');
  assert.equal(patch.github_source?.issue_number, 991);
});

test('#114 first-item-only shape is not dispatchable', () => {
  // 43 of the 44 generic cards, including #114, store only the first list
  // item and no trailing semicolon. Script single-select defaults are
  // Ready for Agent / Human Required / Medium and must not make the card
  // dispatch-ready when the contract text is all placeholder.
  const firstItemOnly = {
    target_repo: 'iMelki/projects-ops',
    project_workstream: 'Agent Infrastructure',
    allowed_file_scope: ['Owning repo issue, docs, scripts, and tests named by the task.'],
    acceptance_criteria: ['Issue is present on the mapped GitHub Project.'],
    test_requirements: ['Run this script in -DryRun mode before broad repair.'],
    risk_level: 'medium' as const,
    readiness: 'ready_for_agent' as const,
    review_mode: 'human_required' as const,
    impact: 'Keeps repository work visible in the mapped operator cockpit and MCK sync.',
    rollback_plan: 'Remove the Project item from the mapped board or set Status=Done if this issue should not be visible in MCK.',
    safety_rules: ['Do not mutate external upstream repos from portfolio repair.'],
  };

  const result = validateDispatchMetadata(firstItemOnly);
  assert.equal(result.canDispatch, false);
  assert.ok(result.missingFields.includes('allowed file scope'));
  assert.ok(result.missingFields.includes('acceptance criteria'));
  assert.ok(result.missingFields.includes('test requirements'));
  assert.ok(result.missingFields.includes('impact'));
  assert.ok(result.missingFields.includes('rollback/fallback plan'));

  // A stored row that already holds the scope default split on commas is
  // the same generated default as a contiguous item sequence, so the array
  // path strips the whole sequence and the field is missing. Bare 'docs'
  // and 'scripts' on their own stay real scopes (see below).
  const commaSplitScope = validateDispatchMetadata({
    ...firstItemOnly,
    allowed_file_scope: [
      'Owning repo issue',
      'docs',
      'scripts',
      'and tests named by the task.',
    ],
  });
  assert.equal(commaSplitScope.canDispatch, false);
  assert.ok(commaSplitScope.missingFields.includes('allowed file scope'));
  assert.ok(commaSplitScope.missingFields.includes('acceptance criteria'));

  assert.equal(isGenericSyncPlaceholder('Issue is present on the mapped GitHub Project.'), true);
  assert.equal(isGenericSyncPlaceholder('Owning repo issue'), true);
  assert.equal(isGenericSyncPlaceholder('docs'), false);
  assert.equal(isGenericSyncPlaceholder('scripts'), false);
  assert.equal(isGenericSyncPlaceholder('and tests named by the task.'), true);
  assert.equal(isGenericSyncPlaceholder('Do not mutate external upstream repos from portfolio repair.'), true);
});

test('#561 full join is not dispatchable', () => {
  // #561 stores the full list joins: items joined with '; ' (0x3b 0x20),
  // each item already ending in '.', so a trailing '.;' follows each,
  // including the last. Invoke-GitHubProjectMutation joins with LF/CRLF.
  const semicolonJoinedAc = [
    'Issue is present on the mapped GitHub Project.',
    'Required dispatch fields are populated for MCK import.',
    'Mapped MCK workspace sync imports or updates the local task mirror.',
  ].join('; ') + ';';
  const semicolonJoinedTests = [
    'Run this script in -DryRun mode before broad repair.',
    'Run mapped MCK workspace sync after Project membership repair.',
  ].join('; ') + ';';
  const semicolonJoinedSafety = [
    'Do not mutate external upstream repos from portfolio repair.',
    'Do not dispatch agents from this repair script.',
  ].join('; ') + ';';
  const lfJoinedInvokeTests = [
    'Run this wrapper in dry-run mode before apply.',
    'Run mapped MCK workspace sync only after endpoint alignment passes.',
  ].join('\n');
  const crlfJoinedInvokeSafety = [
    'Do not mutate external upstream repos.',
    'Do not create MCK-only cards.',
    'Do not dispatch agents from this repair script.',
  ].join('\r\n');

  assert.equal(isGenericSyncPlaceholder(semicolonJoinedAc), true);
  assert.equal(isGenericSyncPlaceholder(semicolonJoinedTests), true);
  assert.equal(isGenericSyncPlaceholder(semicolonJoinedSafety), true);
  assert.equal(isGenericSyncPlaceholder(lfJoinedInvokeTests), true);
  assert.equal(isGenericSyncPlaceholder(crlfJoinedInvokeSafety), true);
  // A proper subset of the joined items is also a placeholder.
  assert.equal(
    isGenericSyncPlaceholder(
      'Issue is present on the mapped GitHub Project.; Required dispatch fields are populated for MCK import.',
    ),
    true,
  );

  const result = validateDispatchMetadata({
    target_repo: 'iMelki/projects-ops',
    project_workstream: 'Agent Infrastructure',
    allowed_file_scope: ['Owning repo issue, docs, scripts, and tests named by the task.'],
    acceptance_criteria: [semicolonJoinedAc],
    test_requirements: [semicolonJoinedTests],
    risk_level: 'medium',
    readiness: 'ready_for_agent',
    review_mode: 'human_required',
    impact: 'Keeps repository work visible in the mapped operator cockpit and MCK sync.',
    rollback_plan: 'Use the generated rollback manifest to restore prior Project field values or remove newly created Project items.',
    safety_rules: [semicolonJoinedSafety],
  });
  assert.equal(result.canDispatch, false);
  assert.ok(result.missingFields.includes('acceptance criteria'));
  assert.ok(result.missingFields.includes('test requirements'));
  assert.ok(result.missingFields.includes('rollback/fallback plan'));
  assert.ok(result.missingFields.includes('impact'));
  assert.ok(result.missingFields.includes('allowed file scope'));

  const invokeNewlines = validateDispatchMetadata({
    target_repo: 'iMelki/projects-ops',
    project_workstream: 'Agent Infrastructure',
    allowed_file_scope: ['Owning repo issue, docs, scripts, and tests named by the task.'],
    acceptance_criteria: [[
      'Issue is present on the mapped GitHub Project.',
      'Required dispatch fields are populated for MCK import.',
      'Mapped MCK workspace sync imports or updates the local task mirror.',
    ].join('\n')],
    test_requirements: [lfJoinedInvokeTests],
    risk_level: 'medium',
    readiness: 'ready_for_agent',
    review_mode: 'human_required',
    impact: 'Keeps repository work visible in the mapped operator cockpit and MCK sync.',
    rollback_plan: 'Use the generated rollback manifest to restore prior Project field values or remove newly created Project items.',
    safety_rules: [crlfJoinedInvokeSafety],
  });
  assert.equal(invokeNewlines.canDispatch, false);
  assert.ok(invokeNewlines.missingFields.includes('acceptance criteria'));
  assert.ok(invokeNewlines.missingFields.includes('test requirements'));

  // A real criterion among joined placeholders is kept, and that field is present.
  const mixed = mergeDispatchMetadataFromUpstream(
    { acceptance_criteria: ['Local criterion stays if upstream is placeholder-only'] },
    { acceptance_criteria: [semicolonJoinedAc] },
  );
  assert.deepEqual(mixed?.acceptance_criteria, ['Local criterion stays if upstream is placeholder-only']);
});

test('buildGitHubImportPreviewResponse preserves priority (P0-P3 & labels), agent, type, domain, and local status', () => {
  const fromProjectFields = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 202,
        title: 'MCK import drops fields',
        body: 'Summary body',
        html_url: 'https://github.com/iMelki/projects-ops/issues/202',
        labels: [{ name: 'bug' }],
      },
      repository: {
        full_name: 'iMelki/projects-ops',
        name: 'projects-ops',
        owner: { login: 'iMelki' },
      },
      project_fields: {
        Priority: 'P1 - High',
        Agent: 'Codex',
        Type: 'Bug',
        Domain: 'Ops',
        Status: 'In Progress',
      },
      status: 'assigned',
    },
  });

  assert.equal(fromProjectFields.preview.priority, 'high');
  assert.equal(fromProjectFields.preview.status, 'assigned');
  assert.equal(fromProjectFields.preview.dispatch_metadata?.agent, 'Codex');
  assert.equal(fromProjectFields.preview.dispatch_metadata?.type, 'Bug');
  assert.equal(fromProjectFields.preview.dispatch_metadata?.domain, 'Ops');

  const fromLabelsAndBody = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 203,
        title: 'Fallback from labels and body',
        body: 'Agent: Gemini\nType: Feature\nDomain: Frontend',
        html_url: 'https://github.com/iMelki/projects-ops/issues/203',
        labels: ['P0'],
      },
      repository: {
        full_name: 'iMelki/projects-ops',
      },
    },
  });

  assert.equal(fromLabelsAndBody.preview.priority, 'urgent');
  assert.equal(fromLabelsAndBody.preview.status, 'inbox');
  assert.equal(fromLabelsAndBody.preview.dispatch_metadata?.agent, 'Gemini');
  assert.equal(fromLabelsAndBody.preview.dispatch_metadata?.type, 'Feature');
  assert.equal(fromLabelsAndBody.preview.dispatch_metadata?.domain, 'Frontend');

  const refreshPlan = buildTaskRefreshPlanFromGitHubPreview(
    {
      title: 'Existing task',
      description: 'Existing body',
      priority: 'normal',
      github_source: fromProjectFields.source_identity,
      dispatch_metadata: { target_repo: 'iMelki/projects-ops' },
    },
    fromProjectFields.preview,
  );

  assert.equal(refreshPlan.update.priority, 'high');
  assert.equal('status' in refreshPlan.update, false);
  assert.equal(refreshPlan.update.dispatch_metadata?.agent, 'Codex');
  assert.equal(refreshPlan.update.dispatch_metadata?.type, 'Bug');
  assert.equal(refreshPlan.update.dispatch_metadata?.domain, 'Ops');
});

test('buildGitHubImportPreviewResponse does not let blank inline fields consume the next line', () => {
  const preview = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 204,
        title: 'Blank inline fields fall back to labels',
        body: [
          'Agent:',
          'Type: Feature',
          'Domain:   ',
          'Priority:',
          'Target Repo: iMelki/mission-control-kanban',
        ].join('\n'),
        html_url: 'https://github.com/iMelki/projects-ops/issues/204',
        labels: ['agent:Codex', 'domain:Backend', 'P1'],
      },
      repository: {
        full_name: 'iMelki/projects-ops',
      },
    },
  });

  assert.equal(preview.preview.dispatch_metadata?.agent, 'Codex');
  assert.equal(preview.preview.dispatch_metadata?.type, 'Feature');
  assert.equal(preview.preview.dispatch_metadata?.domain, 'Backend');
  assert.equal(preview.preview.priority, 'high');
  assert.equal(preview.preview.dispatch_metadata?.target_repo, 'iMelki/mission-control-kanban');

  const allBlank = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 205,
        title: 'Trailing blank inline fields stay undefined',
        body: 'Agent:\nType:\nDomain:\nPriority:\nImpact: Keeps line boundaries',
        html_url: 'https://github.com/iMelki/projects-ops/issues/205',
      },
      repository: {
        full_name: 'iMelki/projects-ops',
      },
    },
  });

  assert.equal(allBlank.preview.dispatch_metadata?.agent, undefined);
  assert.equal(allBlank.preview.dispatch_metadata?.type, undefined);
  assert.equal(allBlank.preview.dispatch_metadata?.domain, undefined);
  assert.equal(allBlank.preview.priority, 'normal');
  assert.equal(allBlank.preview.dispatch_metadata?.impact, 'Keeps line boundaries');
});

test('buildGitHubImportPreviewResponse ignores headings that merely start with agent, type or domain', () => {
  const preview = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 206,
        title: 'Template headings must not become field values',
        body: [
          '## Goal',
          '',
          'Ship it.',
          '',
          '## Agent Suitability',
          '',
          'Choose one:',
          '',
          '- Human Only',
          '',
          '## Type of change',
          '',
          '- [ ] Bug fix',
          '- [x] Feature',
          '',
          '## Domain notes',
          '',
          'Anything goes here.',
        ].join('\n'),
        html_url: 'https://github.com/iMelki/projects-ops/issues/206',
        labels: ['agent:codex', 'type:feature', 'domain:backend'],
      },
      repository: {
        full_name: 'iMelki/projects-ops',
      },
    },
  });

  assert.equal(preview.preview.dispatch_metadata?.agent, 'codex');
  assert.equal(preview.preview.dispatch_metadata?.type, 'feature');
  assert.equal(preview.preview.dispatch_metadata?.domain, 'backend');

  const exact = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 207,
        title: 'Exact headings still win over labels',
        body: '## Agent\n\nGemini\n\n## type\n\nBug\n\n## DOMAIN\n\nOps\n',
        html_url: 'https://github.com/iMelki/projects-ops/issues/207',
        labels: ['agent:codex', 'type:feature', 'domain:backend'],
      },
      repository: {
        full_name: 'iMelki/projects-ops',
      },
    },
  });

  assert.equal(exact.preview.dispatch_metadata?.agent, 'Gemini');
  assert.equal(exact.preview.dispatch_metadata?.type, 'Bug');
  assert.equal(exact.preview.dispatch_metadata?.domain, 'Ops');
});

test('buildGitHubImportPreviewResponse ignores headings that merely start with priority', () => {
  const preview = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 208,
        title: 'Template priority guidance must not override the label',
        body: '## Priority Matrix\n\n- Low\n- High\n',
        html_url: 'https://github.com/iMelki/projects-ops/issues/208',
        labels: ['priority:high'],
      },
      repository: {
        full_name: 'iMelki/projects-ops',
      },
    },
  });

  assert.equal(preview.preview.priority, 'high');

  const exact = buildGitHubImportPreviewResponse({
    request: {
      issue: {
        number: 209,
        title: 'An exact Priority heading still wins',
        body: '## Priority\n\nLow\n',
        html_url: 'https://github.com/iMelki/projects-ops/issues/209',
        labels: ['priority:high'],
      },
      repository: {
        full_name: 'iMelki/projects-ops',
      },
    },
  });

  assert.equal(exact.preview.priority, 'low');
});
