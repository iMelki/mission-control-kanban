import { NextResponse } from 'next/server';
import { pruneDispatchAttemptsWithAudit } from '@/lib/runtime-operations';
import { readGuardedJsonBody, rejectCrossSiteRequest } from '@/lib/same-origin-guard';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const refused = rejectCrossSiteRequest(request);
  if (refused) return refused;

  const parsed = await readGuardedJsonBody(request);
  if (!parsed.ok) return parsed.response;

  const dryRun = parsed.body.dry_run !== false;
  const result = pruneDispatchAttemptsWithAudit({ dryRun });
  return NextResponse.json(result);
}
