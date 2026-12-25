import { NextResponse } from 'next/server';

import {
  LOGIN_PATH,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
  readApiToken,
  safeNextPath,
  sessionCookieValue,
  tokenMatches,
} from '@/lib/api-token-auth';

// Sign-in page for the optional MC_API_TOKEN gate (src/lib/api-token-auth.ts).
// GET shows a form; POST checks the typed token in constant time and, when it
// matches, sets the HttpOnly, SameSite=Strict session cookie and returns to
// the page the visitor came from. The POST is an /api mutation, so the
// same-origin guard in src/proxy.ts refuses it from another site (login CSRF).

type RequestLike = {
  url: string;
  headers: Pick<Headers, 'get'>;
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char] as string);
}

function isHttps(request: RequestLike): boolean {
  const forwarded = request.headers.get('x-forwarded-proto');
  if (forwarded) return forwarded.split(',')[0].trim().toLowerCase() === 'https';
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function renderLoginPage(next: string, error?: string): string {
  const message = error ? `<p role="alert" class="error">${escapeHtml(error)}</p>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Sign in · Mission Control</title>
<style>
body{font-family:system-ui,sans-serif;background:#0f1115;color:#e6e6e6;display:grid;place-items:center;min-height:100vh;margin:0}
form{background:#1a1d24;padding:2rem;border-radius:8px;width:min(22rem,90vw);display:grid;gap:.75rem}
input{padding:.6rem;border-radius:4px;border:1px solid #444;background:#0f1115;color:inherit;font:inherit}
button{padding:.6rem;border:0;border-radius:4px;background:#3b82f6;color:#fff;font:inherit;cursor:pointer}
.error{color:#fca5a5;margin:0}
</style>
</head>
<body>
<form method="post" action="${LOGIN_PATH}">
<h1>Mission Control</h1>
<label for="token">API token</label>
<input id="token" name="token" type="password" autocomplete="current-password" required autofocus>
<input type="hidden" name="next" value="${escapeHtml(next)}">
${message}
<button type="submit">Sign in</button>
</form>
</body>
</html>`;
}

function htmlResponse(body: string, status: number): NextResponse {
  return new NextResponse(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
    },
  });
}

export function loginPageResponse(request: RequestLike, env: Record<string, string | undefined> = process.env): NextResponse {
  if (!readApiToken(env)) {
    return new NextResponse(null, { status: 303, headers: { Location: '/' } });
  }
  const next = safeNextPath(new URL(request.url).searchParams.get('next'));
  return htmlResponse(renderLoginPage(next), 200);
}

export async function sessionCookieHeader(
  request: RequestLike,
  token: string,
): Promise<string> {
  const value = await sessionCookieValue(token);
  const secure = isHttps(request) ? '; Secure' : '';
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure}`;
}

export function clearedSessionCookieHeader(request: RequestLike): string {
  const secure = isHttps(request) ? '; Secure' : '';
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
}

export async function loginSubmitResponse(
  request: RequestLike,
  form: { token: string | null; next: string | null },
  env: Record<string, string | undefined> = process.env,
): Promise<NextResponse> {
  const token = readApiToken(env);
  if (!token) {
    return new NextResponse(null, { status: 303, headers: { Location: '/' } });
  }
  const next = safeNextPath(form.next);
  if (!tokenMatches(form.token, token)) {
    return htmlResponse(renderLoginPage(next, 'That token is not right.'), 401);
  }
  return new NextResponse(null, {
    status: 303,
    headers: {
      Location: next,
      'Set-Cookie': await sessionCookieHeader(request, token),
      'Cache-Control': 'no-store',
    },
  });
}
