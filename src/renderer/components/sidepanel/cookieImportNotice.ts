import type {
  BrowserCookieImportErrorCode,
  BrowserCookieImportResult,
} from '@shared/types/browser';
import type { TFunction } from '@/i18n';

export interface CookieImportNotice {
  failed: boolean;
  text: string;
}

function cookieImportErrorText(
  code: BrowserCookieImportErrorCode | undefined,
  t: TFunction
): string {
  switch (code) {
    case 'keychain-denied':
      return t('Keychain permission denied');
    case 'keychain-unavailable':
      return t('Could not find this browser’s key in the keychain');
    case 'db-locked':
      return t('Browser cookie database is locked');
    case 'safari-unreadable':
      return t('Could not read Safari cookies (Full Disk Access required)');
    case 'decrypt-failed':
      return t('Cookies were found but could not be decrypted');
    case 'unsupported-os':
      return t('Reading encrypted cookies is not supported on this system');
    case 'browser-not-found':
    case 'profile-not-found':
    case 'unsupported-browser':
      return t('This browser profile is no longer available');
    default:
      return t('Could not read the browser’s cookies');
  }
}

/** 结果显示在面板里而不是 toast：导入时网页视图正盖在右下角，toast 会被它挡住 */
export function cookieImportNotice(
  result: BrowserCookieImportResult,
  t: TFunction
): CookieImportNotice {
  if (!result.ok) {
    return {
      failed: true,
      text: t('Cookie import failed: {{reason}}', {
        reason: cookieImportErrorText(result.errorCode, t),
      }),
    };
  }
  const { imported: count, browser, domain } = result;
  return {
    failed: false,
    text:
      count > 0
        ? t('Imported {{count}} cookies from {{browser}}', { count, browser })
        : t('No cookies found for {{domain}} in {{browser}}', { domain, browser }),
  };
}
