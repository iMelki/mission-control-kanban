import { NextResponse } from 'next/server';

const ADMIN_USER_TYPE = 'milky';

export function getSignedInUserType(request?: Request): string {
  const headerUser = request?.headers.get('x-mck-user') || request?.headers.get('x-mck-user-type');
  if (headerUser && headerUser.trim().length > 0) {
    return headerUser.trim();
  }
  const envUser = process.env.MCK_SIGNED_IN_USER || process.env.NEXT_PUBLIC_MCK_SIGNED_IN_USER;
  if (envUser && envUser.trim().length > 0) {
    return envUser.trim();
  }
  return 'Milky';
}

export function isAdminUser(userType?: string | null): boolean {
  return typeof userType === 'string' && userType.trim().toLowerCase() === ADMIN_USER_TYPE;
}

export function requireAdminRequest(request: Request): NextResponse | null {
  const userType = getSignedInUserType(request);
  if (!isAdminUser(userType)) {
    return NextResponse.json(
      { error: 'Admin access required (Milky only)', user_type: userType },
      { status: 403 }
    );
  }
  return null;
}
