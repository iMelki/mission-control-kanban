import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { readApiToken, rejectUnauthenticatedRequest } from '@/lib/api-token-auth';
import { rejectCrossSiteApiMutation } from '@/lib/same-origin-guard';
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
//
// Same-origin guard (src/lib/same-origin-guard.ts). Every POST, PUT, PATCH
// and DELETE under /api, local or tailnet, is refused with 403 when a browser
// sends it from another site. Requests without Origin or Sec-Fetch-Site
// (curl, scripts, agents, incoming webhooks) pass, and GET/HEAD/OPTIONS are
// not checked. Content-Type is left to each route.
//
// API token (src/lib/api-token-auth.ts). Off unless MC_API_TOKEN is set; then
// every page and /api request needs `Authorization: Bearer <token>` or the
// session cookie set by the sign-in page (/api/auth/login). Origin headers are
// never accepted as proof. Only the signed POST to /api/webhooks/* is exempt.
export async function proxy(request: NextRequest) {
  const decision = evaluateTailnetRequest(request, readTailnetAccessConfig(process.env));
  if (!decision.allowed) {
    return NextResponse.json({ error: 'Forbidden', message: decision.reason }, { status: decision.status });
  }
  const response = await rejectUnauthenticatedRequest(request, readApiToken(process.env))
    ?? rejectCrossSiteApiMutation(request)
    ?? NextResponse.next();
  if (decision.tailnet) {
    for (const [name, value] of Object.entries(TAILNET_FRAME_HEADERS)) response.headers.set(name, value);
  }
  return response;
}
