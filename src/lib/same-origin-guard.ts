import { NextResponse } from 'next/server';

// Guards for mutating API routes that browsers can reach.
//
// rejectCrossSiteRequest: a browser marks every request with Sec-Fetch-Site
// and, for POSTs, an Origin header. A request from another site (or another
// subdomain of the same site) is refused with 403. A request that carries
// neither header (curl, scripts, agents, server-to-server callers) passes.
//
// requireJsonContentType: refuses anything that is not application/json
// (parameters such as charset are allowed) with 415, so a body cannot arrive
// as a "simple" cross-site form or text/plain request.

type HeaderSource = { headers: Pick<Headers, 'get'> };

const BLOCKED_FETCH_SITES = new Set(['cross-site', 'same-site']);

function forbidden(message: string) {
  return NextResponse.json({ error: 'Forbidden', message }, { status: 403 });
}

export function rejectCrossSiteRequest(request: HeaderSource): NextResponse | null {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && BLOCKED_FETCH_SITES.has(fetchSite.trim().toLowerCase())) {
    return forbidden('Cross-site requests are not allowed');
  }

  const origin = request.headers.get('origin');
  if (origin !== null) {
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      originHost = null;
    }
    const host = request.headers.get('host')?.trim().toLowerCase() ?? null;
    if (!originHost || !host || originHost !== host) {
      return forbidden('Request origin does not match this host');
    }
  }

  return null;
}

export function requireJsonContentType(request: HeaderSource): NextResponse | null {
  const contentType = request.headers.get('content-type');
  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return NextResponse.json(
      { error: 'Unsupported Media Type', message: 'Content-Type must be application/json' },
      { status: 415 },
    );
  }
  return null;
}
