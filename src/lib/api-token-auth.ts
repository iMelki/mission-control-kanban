import { NextResponse } from 'next/server';

import { isApiPath } from '@/lib/same-origin-guard';

// Optional token auth (ported from upstream crshdn/mission-control v1.1.0
// "auth middleware", adapted to this fork's proxy and guards).
//
// - MC_API_TOKEN unset or blank: nothing changes; every request passes here.
// - MC_API_TOKEN set: every request, pages and /api alike, must prove it holds
//   the token in one of these ways:
//     * `Authorization: Bearer <MC_API_TOKEN>` (agents, scripts, this server's
//       own calls), or
//     * the session cookie (SESSION_COOKIE), which the sign-in page
//       (/api/auth/login) sets only after the token was typed there. It is
//       HttpOnly and SameSite=Strict, and holds an HMAC of the token, not the
//       token itself, or
//     * for the SSE stream /api/events/stream only, `?token=<MC_API_TOKEN>`
//       (EventSource cannot set headers).
//   A page request without any of these is sent to the sign-in page; an /api
//   request gets 401.
// - Origin and Sec-Fetch-Site are never accepted as proof: any non-browser
//   client can send them. They stay CSRF controls only
//   (src/lib/same-origin-guard.ts, applied after this check in src/proxy.ts).
// - Only the signed POST to /api/webhooks/* skips this check; that handler
//   verifies its own signature (src/lib/webhook-signatures.ts). Every other
//   method there, such as GET /api/webhooks/agent-completion, needs auth.
//
// Tokens and cookies are compared in constant time.

export const SESSION_COOKIE = 'mck_session';
export const LOGIN_PATH = '/api/auth/login';
export const LOGOUT_PATH = '/api/auth/logout';
const SESSION_LABEL = 'mck-session-v1';
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

type RequestLike = {
  method: string;
  url: string;
  headers: Pick<Headers, 'get'>;
};

export function readApiToken(env: Record<string, string | undefined>): string | null {
  const raw = env.MC_API_TOKEN?.trim();
  return raw ? raw : null;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1') return true;
  return /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Whether the token may be sent to this URL: only over https, or to this
 * machine over plain http, so it never crosses a network in clear text.
 */
export function mayCarryApiToken(target: string): boolean {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

/**
 * Headers for this server's own calls to its API: the bearer token when auth
 * is on and `target` may carry it (see mayCarryApiToken), otherwise none.
 */
export function apiTokenHeaders(
  target: string,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const token = readApiToken(env);
  if (!token || !mayCarryApiToken(target)) return {};
  return { Authorization: `Bearer ${token}` };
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

/** Constant-time check of a presented token against the configured one. */
export function tokenMatches(presented: string | null | undefined, token: string): boolean {
  if (typeof presented !== 'string') return false;
  return constantTimeEqual(presented.trim(), token);
}

/** The session cookie's value: hex HMAC-SHA256 of a fixed label, keyed by the token. */
export async function sessionCookieValue(token: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(token),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(SESSION_LABEL)));
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

export async function hasValidSessionCookie(request: RequestLike, token: string): Promise<boolean> {
  const presented = readCookie(request.headers.get('cookie'), SESSION_COOKIE);
  if (!presented) return false;
  return constantTimeEqual(presented, await sessionCookieValue(token));
}

function hasValidBearer(request: RequestLike, token: string): boolean {
  const header = request.headers.get('authorization');
  const match = header ? /^Bearer\s+(.+)$/i.exec(header.trim()) : null;
  return Boolean(match && tokenMatches(match[1], token));
}

function normalisedPath(pathname: string): string {
  return pathname.replace(/[\\/]+/g, '/').toLowerCase();
}

function isLiteralPath(path: string): boolean {
  // An encoded or dot-segment spelling never gets an exemption, so it cannot
  // reach another route through one.
  return !/%|\/\.\.?(\/|$)/.test(path);
}

function isSignedWebhookPost(request: RequestLike, path: string): boolean {
  return request.method.toUpperCase() === 'POST'
    && path.startsWith('/api/webhooks/')
    && isLiteralPath(path);
}

function isPublicPath(path: string): boolean {
  if (!isLiteralPath(path)) return false;
  return path === LOGIN_PATH
    || path === LOGOUT_PATH
    || path.startsWith('/_next/static/')
    || path === '/favicon.ico';
}

/** A same-site relative path to return to after sign-in, or '/'. */
export function safeNextPath(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  if (/[\u0000-\u001f]/.test(raw)) return '/';
  return raw;
}

function unauthorized() {
  return NextResponse.json(
    { error: 'Unauthorized' },
    { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
  );
}

export async function rejectUnauthenticatedRequest(
  request: RequestLike,
  token: string | null,
): Promise<NextResponse | null> {
  if (!token) return null;

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return unauthorized();
  }
  const path = normalisedPath(url.pathname);
  if (isSignedWebhookPost(request, path)) return null;
  if (isPublicPath(path)) return null;

  if (hasValidBearer(request, token)) return null;
  if (await hasValidSessionCookie(request, token)) return null;
  if (path === '/api/events/stream' && tokenMatches(url.searchParams.get('token'), token)) return null;

  const isApi = isApiPath(url.pathname);
  const method = request.method.toUpperCase();
  if (!isApi && (method === 'GET' || method === 'HEAD')) {
    // Next's proxy needs an absolute Location; it takes this request's own origin.
    const next = encodeURIComponent(safeNextPath(`${url.pathname}${url.search}`));
    const response = NextResponse.redirect(new URL(`${LOGIN_PATH}?next=${next}`, url), 303);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  return unauthorized();
}
