import { apiTokenHeaders } from '@/lib/api-token-auth';
import { localMissionControlUrl } from '@/lib/config';

// Planning's auto-dispatch: once planning completes and an agent is assigned,
// it POSTs to this server's own dispatch route on loopback. It carries the
// MC_API_TOKEN bearer header (src/lib/api-token-auth.ts) and reports whether
// the dispatch really went through, so a 401 or 500 is not shown as done.

export type PlanningDispatchResult =
  | { ok: true; status: number }
  | { ok: false; status: number | null; error: string };

type FetchLike = (url: string, init: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'json' | 'text'>>;

export async function triggerPlanningDispatch(
  taskId: string,
  {
    fetchImpl = globalThis.fetch as FetchLike,
    env = process.env,
  }: { fetchImpl?: FetchLike; env?: Record<string, string | undefined> } = {},
): Promise<PlanningDispatchResult> {
  const baseUrl = localMissionControlUrl(env);
  const dispatchUrl = `${baseUrl}/api/tasks/${encodeURIComponent(taskId)}/dispatch`;
  console.log(`[Planning] Triggering dispatch: ${dispatchUrl}`);
  try {
    const response = await fetchImpl(dispatchUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...apiTokenHeaders(baseUrl, env) },
    });
    if (response.ok) {
      const data = await response.json().catch(() => null);
      console.log('[Planning] Dispatch successful:', data);
      return { ok: true, status: response.status };
    }
    const errorText = await response.text().catch(() => '');
    console.error(`[Planning] Dispatch failed (${response.status}):`, errorText);
    return { ok: false, status: response.status, error: `Dispatch failed with HTTP ${response.status}` };
  } catch (err) {
    console.error('[Planning] Auto-dispatch error:', err);
    return { ok: false, status: null, error: err instanceof Error ? err.message : String(err) };
  }
}
