import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { LOGIN_PATH } from '@/lib/api-token-auth';
import { clearedSessionCookieHeader } from '@/lib/api-session';

export const dynamic = 'force-dynamic';

// Clears the session cookie. A POST, so the same-origin guard applies.
export function POST(request: NextRequest) {
  return new NextResponse(null, {
    status: 303,
    headers: {
      Location: LOGIN_PATH,
      'Set-Cookie': clearedSessionCookieHeader(request),
      'Cache-Control': 'no-store',
    },
  });
}
