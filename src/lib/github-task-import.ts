import {
  isGenericSyncPlaceholder,
  isExplicitUpstreamListClear,
  mergeDispatchMetadataFromUpstreamDetailed,
  normalizePlaceholderText,
  stripGenericSyncPlaceholders,
  UPSTREAM_CLEAR_SIGNAL,
  type DispatchMetadataMergeDrift,
  normalizeDispatchMetadata,
  stripGeneratedScopePlaceholderTokens,
  type DispatchMetadata,
  type DispatchReadiness,
  type DispatchReviewMode,
  type DispatchRiskLevel,
  validateDispatchMetadata,
} from './dispatch-contract';
import type {
  CreateTaskRequest,
  GitHubSourceIdentity,
  Task,
  TaskPriority,
  TaskStatus,
  UpdateTaskRequest,
} from './types';

type GitHubLabel = string | { name?: string | null };

interface GitHubIssuePayload {
  number?: number | null;
  title?: string | null;
  body?: string | null;
  html_url?: string | null;
  labels?: GitHubLabel[] | null;
}

interface GitHubRepositoryPayload {
  full_name?: string | null;
  name?: string | null;
  owner?: {
    login?: string | null;
  } | null;
}

export interface GitHubImportPreviewRequest {
  issue: GitHubIssuePayload;
  repository?: GitHubRepositoryPayload;
  project_fields?: Record<string, unknown>;
  workspace_id?: string;
  business_id?: string;
  status?: TaskStatus;
}

export interface GitHubImportPreviewTask extends CreateTaskRequest {
  status: TaskStatus;
  workspace_id: string;
  business_id: string;
  github_source?: GitHubSourceIdentity;
}

export interface GitHubImportPreviewResponse {
  source_identity?: GitHubSourceIdentity;
  preview: GitHubImportPreviewTask;
  blockers: string[];
  warnings: string[];
  dispatch_ready: boolean;
  dispatch_blockers: string[];
  existing_task?: Pick<Task, 'id' | 'title' | 'status' | 'priority' | 'created_at' | 'updated_at'>;
}

const ISSUE_URL_REGEX = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)(?:[/?#].*)?$/i;

function normalizeString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeLabel(label: GitHubLabel): string | undefined {
  return typeof label === 'string' ? normalizeString(label) : normalizeString(label?.name);
}

function normalizeListSection(value: string | undefined): string[] | undefined {
  if (isExplicitUpstreamListClear(value)) {
    return [UPSTREAM_CLEAR_SIGNAL];
  }
  if (!value) {
    return undefined;
  }

  const items = value.split(String.fromCharCode(10)).flatMap((line) => {
    const normalized = line.replace(/^(?:\s*[-*]\s*\[[ xX]\]\s*|\s*[-*]\s*|\s*\d+\.\s*)/, '').trim();
    return normalized ? [normalized] : [];
  });

  return items.length > 0 ? items : undefined;
}

function normalizeListValue(value: unknown): string[] | undefined {
  // Recognize an explicit clear on the raw value before splitting on
  // commas, semicolons, or newlines. Empty or unparsable input is not a clear.
  if (isExplicitUpstreamListClear(value)) {
    return [UPSTREAM_CLEAR_SIGNAL];
  }
  const normalized = normalizeString(typeof value === 'number' ? String(value) : value);
  if (!normalized) {
    return undefined;
  }

  // Recognize a generated or generic placeholder on the unsplit GitHub
  // Project field first. Splitting on ';' or ',' would otherwise turn
  // "Owning repo issue; docs; scripts; and tests named by the task" into
  // bare "docs" and "scripts", which are real allowed file scopes.
  if (isGenericSyncPlaceholder(normalized)) {
    return undefined;
  }

  const items = normalized.replaceAll(';', ',').split(',').flatMap((chunk) => chunk.split(String.fromCharCode(10))).flatMap((item) => {
    const normalizedItem = item.replace(/^(?:\s*[-*]\s*\[[ xX]\]\s*|\s*[-*]\s*|\s*\d+\.\s*)/, '').trim();
    return normalizedItem ? [normalizedItem] : [];
  });

  // Strip the generated default as a contiguous sequence first. Filtering
  // placeholder tokens beforehand would drop "Owning repo issue" and leave
  // bare "docs" and "scripts" behind.
  const kept = stripGeneratedScopePlaceholderTokens(items).filter((item) => !isGenericSyncPlaceholder(item));
  return kept.length > 0 ? kept : undefined;
}

function normalizeScalarSection(value: string | undefined): string | undefined {
  const items = normalizeListSection(value);
  return items?.[0] ?? normalizeString(value);
}

function extractHeadingSection(body: string, headings: string[], options: { exact?: boolean } = {}): string | undefined {
  const lines = body.split(/\r?\n/);
  const normalizedHeadings = headings.map((heading) => heading.toLowerCase());
  let active = false;
  const buffer: string[] = [];

  for (const line of lines) {
    const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (headingMatch) {
      const headingText = headingMatch[1].trim().toLowerCase();
      if (active) {
        break;
      }

      // Free-text fields (agent/type/domain) need an exact heading: a prefix match would
      // capture template headings such as "Agent Suitability" or "Type of change".
      active = normalizedHeadings.some(
        (heading) => headingText === heading || (!options.exact && headingText.startsWith(`${heading} `)),
      );
      continue;
    }

    if (active) {
      buffer.push(line);
    }
  }

  const section = buffer.join('\n').trim();
  return section.length > 0 ? section : undefined;
}

function extractInlineField(body: string, patterns: RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const match = body.match(pattern);
    const value = normalizeString(match?.[1]);
    if (value) {
      return value;
    }
  }

  return undefined;
}

function projectFieldValue(projectFields: Record<string, unknown> | undefined, fieldName: string): string | undefined {
  if (!projectFields) {
    return undefined;
  }

  const normalizedTarget = fieldName.trim().toLowerCase();
  const matchingKey = Object.keys(projectFields).find((key) => key.trim().toLowerCase() === normalizedTarget);
  if (!matchingKey) {
    return undefined;
  }

  const value = projectFields[matchingKey];
  return normalizeString(typeof value === 'number' ? String(value) : value);
}

function firstProjectFieldValue(
  projectFields: Record<string, unknown> | undefined,
  fieldNames: string[]
): string | undefined {
  for (const fieldName of fieldNames) {
    const value = projectFieldValue(projectFields, fieldName);
    if (value) {
      return value;
    }
  }

  return undefined;
}

function normalizePriorityToken(raw: string | undefined): TaskPriority | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }

  if (normalized === 'urgent' || normalized === 'critical' || /^p0(?:\b|[\s:-])/.test(normalized)) {
    return 'urgent';
  }
  if (normalized === 'high' || /^p1(?:\b|[\s:-])/.test(normalized)) {
    return 'high';
  }
  if (normalized === 'medium' || normalized === 'normal' || /^p2(?:\b|[\s:-])/.test(normalized)) {
    return 'normal';
  }
  if (normalized === 'low' || /^p3(?:\b|[\s:-])/.test(normalized)) {
    return 'low';
  }

  return undefined;
}

function mapPriority(value: string | undefined, labels: string[]): TaskPriority {
  const fromValue = normalizePriorityToken(value);
  if (fromValue) {
    return fromValue;
  }

  for (const label of labels) {
    const trimmed = label.trim().toLowerCase();
    const candidate = trimmed.startsWith('priority:')
      ? trimmed.slice('priority:'.length).trim()
      : trimmed;
    const fromLabel = normalizePriorityToken(candidate);
    if (fromLabel) {
      return fromLabel;
    }
  }

  return 'normal';
}

function mapReadiness(value: string | undefined): DispatchReadiness | undefined {
  switch (value?.trim().toLowerCase()) {
    case 'raw':
      return 'raw';
    case 'needs grooming':
    case 'needs_grooming':
      return 'needs_grooming';
    case 'ready for agent':
    case 'ready_for_agent':
      return 'ready_for_agent';
    case 'needs human':
    case 'needs_human':
      return 'needs_human';
    default:
      return undefined;
  }
}

function mapReviewMode(value: string | undefined): DispatchReviewMode | undefined {
  switch (value?.trim().toLowerCase()) {
    case 'human required':
    case 'human_required':
      return 'human_required';
    case 'auto checks only':
    case 'auto_checks_only':
      return 'auto_checks_only';
    case 'pair review':
    case 'pair_review':
      return 'pair_review';
    default:
      return undefined;
  }
}

function mapRisk(value: string | undefined): DispatchRiskLevel | undefined {
  switch (value?.trim().toLowerCase()) {
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'critical':
      return 'critical';
    default:
      return undefined;
  }
}

function parseRepoFullName(fullName: string | undefined): { owner?: string; repo?: string } {
  if (!fullName) {
    return {};
  }

  const [owner, repo] = fullName.split('/');
  return {
    owner: normalizeString(owner),
    repo: normalizeString(repo),
  };
}

export function normalizeGitHubSourceIdentity(input: unknown): GitHubSourceIdentity | undefined {
  if (!input || typeof input !== 'object') {
    return undefined;
  }

  const candidate = input as Record<string, unknown>;
  const directOwner = normalizeString(candidate.repo_owner);
  const directRepo = normalizeString(candidate.repo_name);
  const issueUrl = normalizeString(candidate.issue_url);
  const parsedFromUrl = issueUrl ? parseGitHubIssueUrl(issueUrl) : undefined;

  const issueNumberValue = candidate.issue_number;
  const issueNumber = typeof issueNumberValue === 'number'
    ? issueNumberValue
    : typeof issueNumberValue === 'string' && issueNumberValue.trim().length > 0
      ? Number(issueNumberValue)
      : parsedFromUrl?.issue_number;

  const repoOwner = directOwner ?? parsedFromUrl?.repo_owner;
  const repoName = directRepo ?? parsedFromUrl?.repo_name;
  const projectItemId = normalizeString(candidate.project_item_id);

  if (!repoOwner || !repoName || !issueUrl || !issueNumber || Number.isNaN(issueNumber)) {
    return undefined;
  }

  return {
    repo_owner: repoOwner,
    repo_name: repoName,
    issue_number: issueNumber,
    issue_url: issueUrl,
    project_item_id: projectItemId,
  };
}

export type GitHubIssueState = 'open' | 'closed';

/** Issue.state from a Project read, or the boolean `closed` flag on the same payload. */
export function normalizeGitHubIssueState(value: unknown): GitHubIssueState | undefined {
  if (value === true) return 'closed';
  if (value === false) return 'open';
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'closed') return 'closed';
  if (normalized === 'open') return 'open';
  return undefined;
}

export function issueStateFromProjectContent(
  content: { state?: string | null; closed?: boolean | null } | null | undefined,
): GitHubIssueState | undefined {
  const fromState = normalizeGitHubIssueState(content?.state);
  if (fromState) return fromState;
  if (content?.closed === true) return 'closed';
  if (content?.closed === false) return 'open';
  return undefined;
}

/** Attach the stored issue state without changing identity fields. */
export function withGitHubIssueState(
  source: GitHubSourceIdentity | undefined,
  state: unknown,
): GitHubSourceIdentity | undefined {
  if (!source) return undefined;
  const normalized = normalizeGitHubIssueState(state);
  return normalized ? { ...source, state: normalized } : source;
}

export function githubIssueIdentityKey(
  source: Pick<GitHubSourceIdentity, 'repo_owner' | 'repo_name' | 'issue_number'>,
): string {
  return `${source.repo_owner}/${source.repo_name}#${source.issue_number}`.toLowerCase();
}

/**
 * State that may exempt a card into Done.
 * A relink ignores the previous issue's column and any close event that does
 * not name the new issue. Missing proof stays unknown.
 */
export function resolveLinkedIssueState(input: {
  storedState: unknown;
  identityChanged: boolean;
  /** State on the new link, when this request carries one. Ignored unless the issue changed. */
  linkState?: unknown;
  events: ReadonlyArray<{ metadata?: string | null }>;
  issue: Pick<GitHubSourceIdentity, 'repo_owner' | 'repo_name' | 'issue_number'>;
}): GitHubIssueState | undefined {
  const key = githubIssueIdentityKey(input.issue);
  const fromEvents = (requireNamedSource: boolean): GitHubIssueState | undefined => {
    for (const event of input.events) {
      if (!event.metadata) continue;
      let parsed: { issue_closed?: unknown; source?: unknown };
      try {
        parsed = JSON.parse(event.metadata) as { issue_closed?: unknown; source?: unknown };
      } catch {
        continue;
      }
      const named = typeof parsed.source === 'string' ? parsed.source.trim().toLowerCase() : '';
      if (named && named !== key) continue;
      if (requireNamedSource && named !== key) continue;
      const state = parsed.issue_closed === true ? 'closed' : parsed.issue_closed === false ? 'open' : undefined;
      if (state) return state;
    }
    return undefined;
  };

  if (input.identityChanged) {
    const fromLink = normalizeGitHubIssueState(input.linkState);
    if (fromLink) return fromLink;
    return fromEvents(true);
  }

  const stored = normalizeGitHubIssueState(input.storedState);
  if (stored) return stored;
  return fromEvents(false);
}

function isUsableGitHubSourceSubfield(value: unknown): boolean {
  if (value == null) {
    return false;
  }

  if (typeof value === 'number') {
    return value !== 0 && !Number.isNaN(value);
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 && !isGenericSyncPlaceholder(trimmed);
  }

  return false;
}

/**
 * Subfield-level merge of an upstream-derived GitHub source identity into the
 * locally stored identity.
 *
 * Precedence matches `mergeDispatchMetadataFromUpstream`: an absent, empty, or
 * placeholder upstream subfield never wipes a non-empty local subfield, and a
 * non-empty non-placeholder upstream subfield still refreshes.
 */
export function mergeGitHubSourceFromUpstream(
  local: GitHubSourceIdentity | undefined | null,
  upstream: GitHubSourceIdentity | undefined | null,
): GitHubSourceIdentity | undefined {
  const merged: Record<string, unknown> = {};

  if (local && typeof local === 'object') {
    merged.repo_owner = local.repo_owner;
    merged.repo_name = local.repo_name;
    merged.issue_number = local.issue_number;
    merged.issue_url = local.issue_url;
    if (local.project_item_id !== undefined) {
      merged.project_item_id = local.project_item_id;
    }
  }

  if (upstream && typeof upstream === 'object') {
    const upstreamSubfields: Array<[string, unknown]> = [
      ['repo_owner', upstream.repo_owner],
      ['repo_name', upstream.repo_name],
      ['issue_number', upstream.issue_number],
      ['issue_url', upstream.issue_url],
      ['project_item_id', upstream.project_item_id],
    ];
    for (const [key, value] of upstreamSubfields) {
      if (isUsableGitHubSourceSubfield(value)) {
        merged[key] = typeof value === 'string' ? value.trim() : value;
      }
    }
  }

  return normalizeGitHubSourceIdentity(merged);
}

export function parseGitHubIssueUrl(issueUrl: string): GitHubSourceIdentity | undefined {
  const match = issueUrl.match(ISSUE_URL_REGEX);
  if (!match) {
    return undefined;
  }

  return {
    repo_owner: match[1],
    repo_name: match[2],
    issue_number: Number(match[3]),
    issue_url: issueUrl,
  };
}

export function deriveGitHubSourceIdentity(input: {
  github_source?: unknown;
  dispatch_metadata?: DispatchMetadata;
}): GitHubSourceIdentity | undefined {
  const explicit = normalizeGitHubSourceIdentity(input.github_source);
  if (explicit) {
    return explicit;
  }

  const issueUrl = normalizeDispatchMetadata(input.dispatch_metadata)?.source_issue_url;
  return issueUrl ? parseGitHubIssueUrl(issueUrl) : undefined;
}

/**
 * docs/SYNC_FIELD_AUTHORITY.md section 3, rule 5 (T19): an explicit Project
 * field beats a parsed body section. The body only fills a key whose Project
 * field is empty or placeholder-only.
 */
function preferProjectField<T>(projectValue: T | undefined, bodyValue: T | undefined): T | undefined {
  const projectSubstantive = stripGenericSyncPlaceholders(projectValue);
  const hasProjectValue = Array.isArray(projectSubstantive)
    ? projectSubstantive.length > 0
    : typeof projectSubstantive === 'string'
      ? projectSubstantive.trim().length > 0
      : projectSubstantive !== undefined && projectSubstantive !== null;
  return hasProjectValue ? projectValue : bodyValue ?? projectValue;
}

/** Default titles the sync and the preview write when an issue has none. */
export const DEFAULT_GITHUB_ISSUE_TITLES = ['Untitled GitHub issue', 'Untitled GitHub issue import'] as const;
const DEFAULT_GITHUB_ISSUE_TITLE_SET: ReadonlySet<string> = new Set(
  DEFAULT_GITHUB_ISSUE_TITLES.map((title) => normalizePlaceholderText(title)),
);

/**
 * Section 5, rule 7 (T20): an empty, default or placeholder-only title never
 * replaces a local title.
 */
export function isPlaceholderTitle(value: unknown): boolean {
  if (typeof value !== 'string') {
    return true;
  }
  const normalized = normalizePlaceholderText(value);
  return normalized.length === 0 || DEFAULT_GITHUB_ISSUE_TITLE_SET.has(normalized) || isGenericSyncPlaceholder(value);
}

/** Section 5, rule 7 (T20): an empty or placeholder-only body never replaces local. */
export function isPlaceholderBody(value: unknown): boolean {
  if (typeof value !== 'string') {
    return true;
  }
  return normalizePlaceholderText(value).length === 0 || isGenericSyncPlaceholder(value);
}

function buildGitHubImportPreview(input: GitHubImportPreviewRequest): GitHubImportPreviewTask {
  const labels = (input.issue.labels ?? []).flatMap((label) => {
    const normalized = normalizeLabel(label);
    return normalized ? [normalized] : [];
  });
  const projectFields = input.project_fields;
  const repoFromFullName = parseRepoFullName(normalizeString(input.repository?.full_name));
  const repoOwner = normalizeString(input.repository?.owner?.login) ?? repoFromFullName.owner;
  const repoName = normalizeString(input.repository?.name) ?? repoFromFullName.repo;
  const issueUrl = normalizeString(input.issue.html_url);
  const issueNumber = input.issue.number ?? undefined;
  const issueBody = normalizeString(input.issue.body) ?? '';
  const targetRepo = firstProjectFieldValue(projectFields, ['Repo', 'Target Repo'])
    ?? extractInlineField(issueBody, [/^target repo[^\S\r\n]*:[^\S\r\n]*(.+)$/im, /^repo[^\S\r\n]*:[^\S\r\n]*(.+)$/im])
    ?? (repoOwner && repoName ? `${repoOwner}/${repoName}` : undefined);
  const bodyReadiness = normalizeScalarSection(
    extractHeadingSection(issueBody, ['Readiness', 'Dispatch Readiness'])
  ) ?? extractInlineField(issueBody, [/^readiness[^\S\r\n]*:[^\S\r\n]*(.+)$/im, /^dispatch readiness[^\S\r\n]*:[^\S\r\n]*(.+)$/im]);
  const bodyReviewMode = normalizeScalarSection(
    extractHeadingSection(issueBody, ['Review Mode', 'Review'])
  ) ?? extractInlineField(issueBody, [/^review mode[^\S\r\n]*:[^\S\r\n]*(.+)$/im, /^review[^\S\r\n]*:[^\S\r\n]*(.+)$/im]);
  const bodyRisk = normalizeScalarSection(
    extractHeadingSection(issueBody, ['Risk', 'Risk Level'])
  ) ?? extractInlineField(issueBody, [/^risk(?: level)?[^\S\r\n]*:[^\S\r\n]*(.+)$/im]);
  const readiness = mapReadiness(firstProjectFieldValue(projectFields, ['Readiness']))
    ?? mapReadiness(bodyReadiness)
    ?? mapReadiness(labels.find((label) => label.startsWith('readiness:'))?.replace(/^readiness:/, ''));
  const reviewMode = mapReviewMode(firstProjectFieldValue(projectFields, ['Review Mode', 'ReviewMode']))
    ?? mapReviewMode(bodyReviewMode);
  const riskLevel = mapRisk(firstProjectFieldValue(projectFields, ['Risk']))
    ?? mapRisk(bodyRisk)
    ?? mapRisk(labels.find((label) => label.startsWith('risk:'))?.replace(/^risk:/, ''));
  const projectWorkstream = firstProjectFieldValue(projectFields, ['Project', 'Project/Workstream'])
    ?? extractInlineField(issueBody, [/^project(?:\/workstream)?[^\S\r\n]*:[^\S\r\n]*(.+)$/im]);
  const impact = firstProjectFieldValue(projectFields, ['Impact'])
    ?? normalizeString(extractHeadingSection(issueBody, ['Impact', 'Expected Impact']))
    ?? extractInlineField(issueBody, [/^impact[^\S\r\n]*:[^\S\r\n]*(.+)$/im]);
  const agent = firstProjectFieldValue(projectFields, ['Agent'])
    ?? normalizeScalarSection(extractHeadingSection(issueBody, ['Agent'], { exact: true }))
    ?? extractInlineField(issueBody, [/^agent[^\S\r\n]*:[^\S\r\n]*(.+)$/im])
    ?? normalizeString(labels.find((label) => label.toLowerCase().startsWith('agent:'))?.slice('agent:'.length));
  const taskType = firstProjectFieldValue(projectFields, ['Type'])
    ?? normalizeScalarSection(extractHeadingSection(issueBody, ['Type'], { exact: true }))
    ?? extractInlineField(issueBody, [/^type[^\S\r\n]*:[^\S\r\n]*(.+)$/im])
    ?? normalizeString(labels.find((label) => label.toLowerCase().startsWith('type:'))?.slice('type:'.length));
  const domain = firstProjectFieldValue(projectFields, ['Domain'])
    ?? normalizeScalarSection(extractHeadingSection(issueBody, ['Domain'], { exact: true }))
    ?? extractInlineField(issueBody, [/^domain[^\S\r\n]*:[^\S\r\n]*(.+)$/im])
    ?? normalizeString(labels.find((label) => label.toLowerCase().startsWith('domain:'))?.slice('domain:'.length));
  const priorityValue = firstProjectFieldValue(projectFields, ['Priority'])
    ?? normalizeScalarSection(extractHeadingSection(issueBody, ['Priority'], { exact: true }))
    ?? extractInlineField(issueBody, [/^priority[^\S\r\n]*:[^\S\r\n]*(.+)$/im]);

  const dispatchMetadata = normalizeDispatchMetadata({
    source_issue_url: issueUrl,
    target_repo: targetRepo,
    project_workstream: projectWorkstream,
    allowed_file_scope: preferProjectField(
      normalizeListValue(firstProjectFieldValue(projectFields, ['Allowed File Scope', 'Allowed Files', 'File Scope', 'Scope'])),
      normalizeListSection(extractHeadingSection(issueBody, ['Allowed File Scope', 'Allowed Files', 'File Scope'])),
    ),
    acceptance_criteria: preferProjectField(
      normalizeListValue(firstProjectFieldValue(projectFields, ['Acceptance Criteria', 'Definition of Done', 'Success Criteria'])),
      normalizeListSection(extractHeadingSection(issueBody, ['Acceptance Criteria', 'Definition of Done', 'Success Criteria'])),
    ),
    test_requirements: preferProjectField(
      normalizeListValue(firstProjectFieldValue(projectFields, ['Test Requirements', 'Validation', 'Verification', 'Tests'])),
      normalizeListSection(extractHeadingSection(issueBody, ['Test Requirements', 'Validation', 'Verification'])),
    ),
    risk_level: riskLevel,
    readiness,
    review_mode: reviewMode,
    impact,
    rollback_plan: preferProjectField(
      firstProjectFieldValue(projectFields, ['Rollback / Fallback Plan', 'Rollback / Fallback', 'Rollback', 'Fallback Plan', 'Fallback']),
      extractHeadingSection(issueBody, ['Rollback', 'Rollback / Fallback Plan', 'Rollback / Fallback', 'Fallback Plan']),
    ),
    safety_rules: preferProjectField(
      normalizeListValue(firstProjectFieldValue(projectFields, ['Safety Rules', 'Guardrails'])),
      normalizeListSection(extractHeadingSection(issueBody, ['Safety Rules', 'Guardrails'])),
    ),
    agent,
    type: taskType,
    domain,
  });

  const githubSource = issueUrl && issueNumber && repoOwner && repoName
    ? normalizeGitHubSourceIdentity({
        repo_owner: repoOwner,
        repo_name: repoName,
        issue_number: issueNumber,
        issue_url: issueUrl,
        project_item_id: firstProjectFieldValue(projectFields, ['Project Item ID']),
      })
    : undefined;

  return {
    title: normalizeString(input.issue.title) ?? 'Untitled GitHub issue import',
    description: issueBody || undefined,
    priority: mapPriority(priorityValue, labels),
    status: input.status ?? 'inbox',
    workspace_id: input.workspace_id ?? 'default',
    business_id: input.business_id ?? 'default',
    dispatch_metadata: dispatchMetadata,
    github_source: githubSource,
  };
}

export function buildGitHubImportPreviewResponse(input: {
  request: GitHubImportPreviewRequest;
  existingTask?: Pick<Task, 'id' | 'title' | 'status' | 'priority' | 'created_at' | 'updated_at'>;
}): GitHubImportPreviewResponse {
  const preview = buildGitHubImportPreview(input.request);
  const sourceIdentity = preview.github_source;
  const validation = validateDispatchMetadata(preview.dispatch_metadata);
  const blockers = [...validation.blockers];
  const warnings = [...validation.warnings];

  if (!sourceIdentity) {
    blockers.unshift('Missing GitHub source identity (repo owner/name, issue number, or issue URL)');
  }

  if (input.existingTask) {
    blockers.unshift(`GitHub issue already imported as task ${input.existingTask.id}`);
  }

  return {
    source_identity: sourceIdentity,
    preview,
    blockers,
    warnings,
    dispatch_ready: validation.canDispatch,
    dispatch_blockers: validation.blockers,
    existing_task: input.existingTask,
  };
}

export interface GitHubTaskRefreshPlan {
  update: UpdateTaskRequest;
  /** `dispatch_metadata.<key>` names the upstream explicitly cleared. */
  explicit_clears: string[];
  /** Upstream values for local-owned keys that differ from local; not applied. */
  local_owned_drift: DispatchMetadataMergeDrift[];
}

export function buildTaskRefreshPlanFromGitHubPreview(
  currentTask: Pick<Task, 'title' | 'description' | 'priority' | 'github_source' | 'dispatch_metadata'>,
  preview: GitHubImportPreviewTask
): GitHubTaskRefreshPlan {
  // Key-level merge: upstream non-empty non-placeholder keys refresh,
  // local keys stay. See mergeDispatchMetadataFromUpstreamDetailed.
  const dispatch = mergeDispatchMetadataFromUpstreamDetailed(
    currentTask.dispatch_metadata,
    preview.dispatch_metadata,
  );

  return {
    update: {
      title: isPlaceholderTitle(preview.title) ? currentTask.title : preview.title,
      description: isPlaceholderBody(preview.description) ? currentTask.description : preview.description,
      priority: preview.priority ?? currentTask.priority,
      // Subfield-level merge: absent, empty, or placeholder upstream subfields
      // never wipe a non-empty local subfield; non-empty upstream subfields refresh.
      github_source: mergeGitHubSourceFromUpstream(
        currentTask.github_source,
        preview.github_source,
      ) ?? null,
      dispatch_metadata: dispatch.merged,
    },
    explicit_clears: dispatch.explicit_clears,
    local_owned_drift: dispatch.local_owned_drift,
  };
}

export function buildTaskRefreshUpdateFromGitHubPreview(
  currentTask: Pick<Task, 'title' | 'description' | 'priority' | 'github_source' | 'dispatch_metadata'>,
  preview: GitHubImportPreviewTask
): UpdateTaskRequest {
  return buildTaskRefreshPlanFromGitHubPreview(currentTask, preview).update;
}
