import type { NextRequest } from 'next/server';

import { loginPageResponse, loginSubmitResponse } from '@/lib/api-session';

export const dynamic = 'force-dynamic';

export function GET(request: NextRequest) {
  return loginPageResponse(request);
}

export async function POST(request: NextRequest) {
  let token: string | null = null;
  let next: string | null = null;
  try {
    const form = await request.formData();
    const rawToken = form.get('token');
    const rawNext = form.get('next');
    token = typeof rawToken === 'string' ? rawToken : null;
    next = typeof rawNext === 'string' ? rawNext : null;
  } catch {
    // Not a form body: treated as a wrong token below.
  }
  return loginSubmitResponse(request, { token, next });
}
