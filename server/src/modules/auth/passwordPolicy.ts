/**
 * Single shared password policy enforced identically by the Rota client UI
 * and backend auth endpoints. Never duplicate password rules elsewhere.
 */
export interface PasswordRuleResult {
  id: 'min_length' | 'has_letter' | 'has_number';
  label: string;
  met: boolean;
}

export const PASSWORD_MIN_LENGTH = 8;

export const PASSWORD_RULES: {
  id: PasswordRuleResult['id'];
  label: string;
  test: (password: string) => boolean;
  errorMessage: string;
}[] = [
  {
    id: 'min_length',
    label: 'At least 8 characters',
    test: (pw: string) => pw.length >= PASSWORD_MIN_LENGTH,
    errorMessage: 'Password must be at least 8 characters long.',
  },
  {
    id: 'has_letter',
    label: 'Includes a letter',
    test: (pw: string) => /[A-Za-z]/.test(pw),
    errorMessage: 'Include at least 1 letter in your password.',
  },
  {
    id: 'has_number',
    label: 'Includes a number',
    test: (pw: string) => /\d/.test(pw),
    errorMessage: 'Include at least 1 number in your password.',
  },
];

export function evaluatePasswordRules(password: string): PasswordRuleResult[] {
  return PASSWORD_RULES.map((rule) => ({
    id: rule.id,
    label: rule.label,
    met: rule.test(password),
  }));
}

export function validatePasswordAgainstPolicy(
  password: string,
  requireStrength = true
): string | null {
  if (!password) {
    return 'Password is required.';
  }
  const rulesToCheck = requireStrength ? PASSWORD_RULES : [PASSWORD_RULES[0]];
  for (const rule of rulesToCheck) {
    if (!rule.test(password)) {
      return rule.errorMessage;
    }
  }
  return null;
}
