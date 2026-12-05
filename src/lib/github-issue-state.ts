import { queryAll } from './db';
import {
  githubIssueIdentityKey,
  normalizeGitHubSourceIdentity,
  resolveLinkedIssueState,
  type GitHubIssueState,
} from './github-task-import';
import type { GitHubSourceIdentity } from './types';

export interface StoredIssueTask {
  id: string;
  source_issue_state?: unknown;
  source_repo_owner?: string | null;
  source_repo_name?: string | null;
  source_issue_number?: number | null;
  source_issue_url?: string | null;
  source_project_item_id?: string | null;
}

/** Newest needs-evidence sync events first, one query for the whole id set. */
export function needsEvidenceEventsByTask(
  taskIds: readonly string[],
): Map<string, Array<{ metadata: string }>> {
  const ids = [...new Set(taskIds.filter((id) => id.length > 0))];
  const grouped = new Map<string, Array<{ metadata: string }>>();
  if (ids.length === 0) return grouped;

  const rows = queryAll<{ task_id: string; metadata: string }>(
    `SELECT task_id, metadata FROM events
     WHERE type = 'task_needs_evidence' AND metadata IS NOT NULL
       AND task_id IN (${ids.map(() => '?').join(',')})
     ORDER BY created_at DESC`,
    ids,
  );
  for (const row of rows) {
    const list = grouped.get(row.task_id);
    if (list) list.push({ metadata: row.metadata });
    else grouped.set(row.task_id, [{ metadata: row.metadata }]);
  }
  return grouped;
}

export function storedGitHubSource(task: StoredIssueTask): GitHubSourceIdentity | undefined {
  return normalizeGitHubSourceIdentity({
    repo_owner: task.source_repo_owner,
    repo_name: task.source_repo_name,
    issue_number: task.source_issue_number,
    issue_url: task.source_issue_url,
    project_item_id: task.source_project_item_id,
  });
}

/** Issue state the board and PATCH both use. Does not call GitHub. */
export function issueStateForStoredTask(
  task: StoredIssueTask,
  events: ReadonlyArray<{ metadata?: string | null }>,
): GitHubIssueState | undefined {
  const source = storedGitHubSource(task);
  if (!source) return undefined;
  return resolveLinkedIssueState({
    storedState: task.source_issue_state,
    identityChanged: false,
    events,
    issue: source,
  });
}

export function linkedIssueIdentityChanged(
  existing: GitHubSourceIdentity | null | undefined,
  effective: GitHubSourceIdentity | null | undefined,
): boolean {
  if (!effective) return false;
  if (!existing) return true;
  return githubIssueIdentityKey(existing) !== githubIssueIdentityKey(effective);
}
