import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import {
  TAILNET_FRAME_HEADERS,
  evaluateTailnetRequest,
  readTailnetAccessConfig,
} from '@/lib/tailnet-access.mjs';

// Tailnet access guard (docs/TAILNET_ACCESS.md). With MCK_TAILNET_HOSTS unset
// this passes every request through unchanged. It runs on every path (no
// matcher), so pages, /api and /_next assets reached through a tailnet name
// are all held to the same rule. Responses on a listed tailnet name also
// forbid framing; local responses keep their headers as before.
export function proxy(request: NextRequest) {
  const decision = evaluateTailnetRequest(request, readTailnetAccessConfig(process.env));
  if (!decision.allowed) {
    return NextResponse.json({ error: 'Forbidden', message: decision.reason }, { status: decision.status });
  }
  const response = NextResponse.next();
  if (decision.tailnet) {
    for (const [name, value] of Object.entries(TAILNET_FRAME_HEADERS)) response.headers.set(name, value);
  }
  return response;
}
