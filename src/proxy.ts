import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { evaluateTailnetRequest, readTailnetAccessConfig } from '@/lib/tailnet-access.mjs';

// Tailnet access guard (docs/TAILNET_ACCESS.md). With MCK_TAILNET_HOSTS unset
// this passes every request through unchanged. It runs on every path (no
// matcher), so pages, /api and /_next assets reached through a tailnet name
// are all held to the same rule.
export function proxy(request: NextRequest) {
  const decision = evaluateTailnetRequest(request, readTailnetAccessConfig(process.env));
  if (decision.allowed) return NextResponse.next();
  return NextResponse.json({ error: 'Forbidden', message: decision.reason }, { status: decision.status });
}
