import { NextResponse } from 'next/server';

import { isApiPath, isBrowserRequest, rejectCrossSiteRequest } from '@/lib/same-origin-guard';

// Optional bearer-token auth for /api (ported from upstream crshdn/mission-control
// v1.1.0 "auth middleware", adapted to this fork's proxy and guards).
//
// - MC_API_TOKEN unset or blank: nothing changes; every request passes here.
// - MC_API_TOKEN set: every request under /api must either
//     * come from this app's own pages (a same-origin browser request, judged
//       by the same rules as src/lib/same-origin-guard.ts), or
//     * send `Authorization: Bearer <MC_API_TOKEN>`, or
//     * for the SSE stream /api/events/stream only, send `?token=<MC_API_TOKEN>`
//       (EventSource cannot set headers).
//   Anything else gets 401.
// - /api/webhooks/* is never checked here: those routes verify their own
//   signatures (src/lib/webhook-signatures.ts).
//
// Tokens are compared in constant time.

type RequestLike = {
  method: string;
  url: string;
  headers: Pick<Headers, 'get'>;
};

export function readApiToken(env: Record<string, string | undefined>): string | null {
  const raw = env.MC_API_TOKEN?.trim();
  return raw ? raw : null;
}

/** Headers for this server's own calls to its API (empty when auth is off). */
export function apiTokenHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const token = readApiToken(env);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

function normalisedPath(pathname: string): string {
  return pathname.replace(/[\\/]+/g, '/').toLowerCase();
}

function isWebhookPath(pathname: string): boolean {
  const path = normalisedPath(pathname);
  // Only a literal, already-normalised webhook path is exempt, so an encoded or
  // dot-segment spelling cannot reach another route through the exemption.
  return path.startsWith('/api/webhooks/') && !/%|\/\.\.?(\/|$)/.test(path);
}

function isSameOriginBrowserRequest(request: RequestLike): boolean {
  if (!isBrowserRequest(request)) return false;
  const fetchSite = request.headers.get('sec-fetch-site');
  // `none` is a typed URL or bookmark, not the app's own page: it needs the token.
  if (fetchSite !== null && fetchSite.trim().toLowerCase() !== 'same-origin') return false;
  return rejectCrossSiteRequest(request) === null;
}

function unauthorized() {
  return NextResponse.json(
    { error: 'Unauthorized' },
    { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
  );
}

export function rejectUnauthenticatedApiRequest(
  request: RequestLike,
  token: string | null,
): NextResponse | null {
  if (!token) return null;

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return unauthorized();
  }
  if (!isApiPath(url.pathname)) return null;
  if (isWebhookPath(url.pathname)) return null;
  if (isSameOriginBrowserRequest(request)) return null;

  if (normalisedPath(url.pathname) === '/api/events/stream') {
    const queryToken = url.searchParams.get('token');
    if (queryToken !== null && constantTimeEqual(queryToken, token)) return null;
  }

  const header = request.headers.get('authorization');
  const match = header ? /^Bearer\s+(.+)$/i.exec(header.trim()) : null;
  if (match && constantTimeEqual(match[1].trim(), token)) return null;

  return unauthorized();
}
