import { getTranslation } from '@shared/i18n';
import type { BrowserCookieImportResult } from '@shared/types/browser';
import { expect, it } from 'vitest';
import { cookieImportNotice } from './cookieImportNotice';

const zh = (key: string, params?: Record<string, string | number>) =>
  getTranslation('zh', key, params);
const result = (over: Partial<BrowserCookieImportResult>): BrowserCookieImportResult => ({
  ok: true,
  imported: 0,
  skipped: 0,
  browser: 'Google Chrome',
  domain: 'example.com',
  ...over,
});

it('tells the user how many cookies arrived, or that there were none', () => {
  expect(cookieImportNotice(result({ imported: 2 }), zh)).toEqual({
    failed: false,
    text: '已从 Google Chrome 导入 2 条 Cookie',
  });
  expect(cookieImportNotice(result({}), zh)).toEqual({
    failed: false,
    text: '在 Google Chrome 中未找到 example.com 的 Cookie',
  });
});

it('explains a failure in the user’s language and never shows the raw internal message', () => {
  const failed = (errorCode: BrowserCookieImportResult['errorCode']) =>
    cookieImportNotice(result({ ok: false, errorCode, error: 'raw internal text' }), zh);
  expect(failed('keychain-denied')).toEqual({
    failed: true,
    text: 'Cookie 导入失败：钥匙串权限被拒绝',
  });
  expect(failed('decrypt-failed').text).toBe('Cookie 导入失败：找到了 Cookie，但无法解密');
  expect(failed(undefined).text).not.toContain('raw internal text');
});
