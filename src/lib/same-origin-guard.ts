import { NextResponse } from 'next/server';

// Guards for mutating API routes that browsers can reach.
//
// rejectCrossSiteRequest: refuses a browser request that comes from another
// site with 403.
//   - When Sec-Fetch-Site is present it decides alone: `same-origin` and
//     `none` pass, anything else (`cross-site`, `same-site`, unknown values)
//     is refused. Origin and Host are not consulted, so a reverse proxy that
//     rewrites Host does not break same-origin requests.
//   - When Sec-Fetch-Site is absent but Origin is present, the Origin must
//     parse (not `null`) and match the request's scheme and host. The request
//     host is the first X-Forwarded-Host value if present, else Host; hosts
//     are compared case-insensitively with default ports (:443 for https,
//     :80 for http) dropped. The request scheme is the first
//     X-Forwarded-Proto value if present, else the protocol of request.url.
//   - A request with neither header (curl, scripts, agents, server-to-server
//     callers) passes.
//
// rejectCrossSiteApiMutation: applies rejectCrossSiteRequest to every
// POST/PUT/PATCH/DELETE under /api. src/proxy.ts calls it for every request,
// so each mutating API route is covered without its own call. GET, HEAD and
// OPTIONS, and paths outside /api, are left alone. It checks only where a
// request came from: Content-Type stays a per-route choice (see
// readGuardedJsonBody), so uploads and webhooks keep their own body rules.
//
// readGuardedJsonBody: reads the body once and parses it as a JSON object,
// falling back to {} when it is empty or does not parse.
//   - Non-browser requests (no Sec-Fetch-Site, no Origin) are not checked for
//     Content-Type, so existing script callers keep working.
//   - Browser requests must send application/json (parameters such as
//     charset are allowed), or get 415, so a body cannot arrive as a "simple"
//     cross-site form or text/plain request. The one exception is an empty
//     body with no Content-Type, which is read as {}.

type HeaderSource = { headers: Pick<Headers, 'get'> };
type RequestLike = HeaderSource & { url: string };
type BodySource = HeaderSource & { text(): Promise<string> };

export type GuardedJsonBody =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: NextResponse };

const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function forbidden(message: string) {
  return NextResponse.json({ error: 'Forbidden', message }, { status: 403 });
}

function firstHeaderValue(request: HeaderSource, name: string): string | null {
  const raw = request.headers.get(name);
  if (raw === null) return null;
  const first = raw.split(',')[0]?.trim() ?? '';
  return first === '' ? null : first;
}

function requestScheme(request: RequestLike): string | null {
  const forwarded = firstHeaderValue(request, 'x-forwarded-proto');
  if (forwarded !== null) return `${forwarded.toLowerCase().replace(/:$/, '')}:`;
  try {
    return new URL(request.url).protocol.toLowerCase();
  } catch {
    return null;
  }
}

// Normalises "host[:port]" for the given scheme: lower-cased, with the
// scheme's default port dropped. Returns null when it cannot be parsed.
function normaliseHost(host: string, scheme: string): string | null {
  if (host === '' || /[\s/?#@\\]/.test(host)) return null;
  try {
    return new URL(`${scheme}//${host}`).host.toLowerCase();
  } catch {
    return null;
  }
}

export function isBrowserRequest(request: HeaderSource): boolean {
  return request.headers.get('sec-fetch-site') !== null || request.headers.get('origin') !== null;
}

export function rejectCrossSiteRequest(request: RequestLike): NextResponse | null {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null) {
    if (ALLOWED_FETCH_SITES.has(fetchSite.trim().toLowerCase())) return null;
    return forbidden('Cross-site requests are not allowed');
  }

  const origin = request.headers.get('origin');
  if (origin === null) return null;

  let originUrl: URL;
  try {
    originUrl = new URL(origin.trim());
  } catch {
    return forbidden('Request origin is not allowed');
  }
  // `Origin: null` does not parse; opaque origins have no usable host.
  if (originUrl.origin === 'null' || originUrl.host === '') {
    return forbidden('Request origin is not allowed');
  }

  const originScheme = originUrl.protocol.toLowerCase();
  const scheme = requestScheme(request);
  if (scheme === null || scheme !== originScheme) {
    return forbidden('Request origin does not match this host');
  }

  const rawHost = firstHeaderValue(request, 'x-forwarded-host') ?? request.headers.get('host')?.trim() ?? '';
  const host = normaliseHost(rawHost, scheme);
  const originHost = normaliseHost(originUrl.host, originScheme);
  if (!host || !originHost || host !== originHost) {
    return forbidden('Request origin does not match this host');
  }

  return null;
}

// Decodes every %XX escape for an ASCII character (%00-%7F) and leaves all
// other text as it is. It never throws, so a malformed escape elsewhere in
// the path (`/%61pi/tasks/%ZZ`) cannot stop the rest from being decoded.
// Only ASCII matters here: `api`, `/` and `\` are ASCII, and a UTF-8
// multi-byte escape can never decode to an ASCII character.
function decodeAsciiEscapes(pathname: string): string {
  return pathname.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

// Resolves `.` and `..` segments, so a decoded `/x/%2e%2e/api` is read as
// `/api`.
function removeDotSegments(pathname: string): string {
  const out: string[] = [];
  for (const segment of pathname.split('/')) {
    if (segment === '.') continue;
    if (segment === '..') {
      if (out.length > 1) out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.join('/');
}

function startsWithApi(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

// True for /api and anything below it. ASCII escapes are decoded, backslashes
// are read as slashes, repeated slashes are collapsed and case is ignored, so
// an unusual spelling of the same path is still covered. The path is checked
// both before and after dot segments are resolved: the router splits only on
// literal slashes, so an encoded `..%5c..` inside an /api segment must not be
// allowed to resolve /api away. Matching a few extra paths is harmless because
// same-origin and non-browser requests pass anyway.
export function isApiPath(pathname: string): boolean {
  const collapsed = decodeAsciiEscapes(pathname).replace(/[\\/]+/g, '/').toLowerCase();
  return startsWithApi(collapsed) || startsWithApi(removeDotSegments(collapsed));
}

export function isMutatingApiRequest(request: { method: string; url: string }): boolean {
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) return false;
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return false;
  }
  return isApiPath(pathname);
}

export function rejectCrossSiteApiMutation(request: RequestLike & { method: string }): NextResponse | null {
  if (!isMutatingApiRequest(request)) return null;
  return rejectCrossSiteRequest(request);
}

function isJsonContentType(contentType: string): boolean {
  return contentType.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

function unsupportedMediaType() {
  return NextResponse.json(
    { error: 'Unsupported Media Type', message: 'Content-Type must be application/json' },
    { status: 415 },
  );
}

function parseJsonObject(text: string): Record<string, unknown> {
  if (text.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function readGuardedJsonBody(request: BodySource): Promise<GuardedJsonBody> {
  const text = await request.text().catch(() => '');
  if (!isBrowserRequest(request)) {
    return { ok: true, body: parseJsonObject(text) };
  }

  const contentType = request.headers.get('content-type');
  if (contentType === null || contentType.trim() === '') {
    if (text.length === 0) return { ok: true, body: {} };
    return { ok: false, response: unsupportedMediaType() };
  }
  if (!isJsonContentType(contentType)) {
    return { ok: false, response: unsupportedMediaType() };
  }
  return { ok: true, body: parseJsonObject(text) };
}
