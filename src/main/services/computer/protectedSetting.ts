const PROTECTED_AUTH = /windows 安全中心|windows security/i;

export function isProtectedAuthText(text: string): boolean {
  return PROTECTED_AUTH.test(text);
}

export const PROTECTED_SETTING_MESSAGE =
  'This needs Touch ID, a password, or an administrator/security prompt. Stop and ask the user to authenticate; do not click the prompt or change values.';
