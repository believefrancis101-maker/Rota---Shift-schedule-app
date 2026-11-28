export interface ParsedInviteDeepLink {
  isInvite: boolean;
  token?: string;
  code?: string;
  email?: string;
  targetRoute?: '/invite' | '/auth';
}

/**
 * Parses URLs or route params from universal/personal invite links.
 * Any valid invite token or code bypasses the account-type chooser directly
 * into the team-member join flow with invite details prefilled.
 */
export function parseInviteDeepLink(input: {
  url?: string | null;
  params?: Record<string, string | string[] | undefined>;
}): ParsedInviteDeepLink {
  const fromParams = (key: string): string | undefined => {
    const val = input.params?.[key];
    if (Array.isArray(val)) return val[0]?.trim() || undefined;
    return typeof val === 'string' && val.trim() ? val.trim() : undefined;
  };

  let token = fromParams('token');
  let code = (fromParams('code') || fromParams('inviteCode'))?.toUpperCase();
  let email = fromParams('email');

  if (input.url) {
    try {
      const qIdx = input.url.indexOf('?');
      if (qIdx >= 0) {
        const search = new URLSearchParams(input.url.slice(qIdx + 1));
        token = token || search.get('token')?.trim() || undefined;
        const urlCode = search.get('code') || search.get('inviteCode');
        if (!code && urlCode?.trim()) code = urlCode.trim().toUpperCase();
        email = email || search.get('email')?.trim() || undefined;
      }
    } catch {}
  }

  if (token) {
    return { isInvite: true, token, code, email, targetRoute: '/invite' };
  }
  if (code) {
    return { isInvite: true, code, email, targetRoute: '/auth' };
  }
  return { isInvite: false };
}
