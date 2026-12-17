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
