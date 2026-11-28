import {
  evaluatePasswordRules,
  validatePasswordAgainstPolicy,
  PASSWORD_RULES,
} from '../../server/src/modules/auth/passwordPolicy';

export { evaluatePasswordRules, PASSWORD_RULES };

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export function validateRequiredText(
  value: string,
  fieldLabel: string,
  minLength = 2
): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return `${fieldLabel} is required.`;
  }
  if (trimmed.length < minLength) {
    return `${fieldLabel} must be at least ${minLength} characters.`;
  }
  return null;
}

export function validateEmail(value: string, label = 'Email address'): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return `${label} is required.`;
  }
  if (!EMAIL_REGEX.test(trimmed)) {
    return `Enter a valid ${label.toLowerCase()} (e.g. name@company.com).`;
  }
  return null;
}

export function validatePassword(value: string, requireStrength: boolean): string | null {
  return validatePasswordAgainstPolicy(value, requireStrength);
}

export function extractInviteCodeFromInput(rawInput: string): string {
  const trimmed = rawInput.trim();
  const match = trimmed.match(/[?&]code=([^&\s]+)/i);
  return (match?.[1] ? decodeURIComponent(match[1]) : trimmed).toUpperCase().trim();
}

export function validateInviteCode(rawInput: string): string | null {
  const extracted = extractInviteCodeFromInput(rawInput);
  if (!extracted) {
    return 'Company invite code or link is required.';
  }
  if (extracted.length < 4 || /\s/.test(extracted)) {
    return 'Enter a valid invite code (e.g. ROTA-ACME-01) or paste the invite link.';
  }
  return null;
}

function parseIsoCalendarDate(dateStr: string): Date | null {
  const trimmed = dateStr.trim();
  if (!ISO_DATE_REGEX.test(trimmed)) return null;
  const [y, m, d] = trimmed.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  if (
    parsed.getUTCFullYear() !== y ||
    parsed.getUTCMonth() !== m - 1 ||
    parsed.getUTCDate() !== d
  ) {
    return null;
  }
  return parsed;
}

export function validateLeaveDateRange(
  startDate: string,
  endDate: string
): { startError: string | null; endError: string | null } {
  const startTrimmed = startDate.trim();
  const endTrimmed = endDate.trim();
  let startError: string | null = null;
  let endError: string | null = null;

  const startObj = parseIsoCalendarDate(startTrimmed);
  const endObj = parseIsoCalendarDate(endTrimmed);

  if (!startTrimmed) {
    startError = 'Start date is required.';
  } else if (!startObj) {
    startError = 'Use valid YYYY-MM-DD format (e.g. 2026-11-28).';
  }

  if (!endTrimmed) {
    endError = 'End date is required.';
  } else if (!endObj) {
    endError = 'Use valid YYYY-MM-DD format (e.g. 2026-11-30).';
  } else if (startObj && endObj.getTime() < startObj.getTime()) {
    endError = 'End date cannot be earlier than start date.';
  }

  return { startError, endError };
}
