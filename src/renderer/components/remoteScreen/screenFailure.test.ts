import { describe, expect, it } from 'vitest';
import { translate } from '../../../shared/i18n';
import { connectFailureText, inputFailureText, isLinkFailure } from './screenFailure';

const zh = (key: string) => translate('zh', key);
const GENERIC_INPUT = '操作没有送达远程电脑，请重试';
const GENERIC_CONNECT = '没能打开远程画面，请重试';

describe('screen failure text', () => {
  it.each([
    ['accessibility', /辅助功能.*系统设置/],
    ['screen-locked', /已锁屏.*解锁/],
    ['disabled', /设置 → 设备.*允许远程屏幕控制/],
    ['sensitive-target', /密码和系统安全窗口.*电脑/],
    ['offline', /连接.*网络/],
  ])('explains a refused action: %s', (code, expected) => {
    expect(inputFailureText(zh, code)).toMatch(expected);
  });

  it.each([undefined, '', 'code-from-a-newer-desktop', 'toString'])(
    'stays generic when the reason is %o',
    (code) => {
      expect(inputFailureText(zh, code)).toBe(GENERIC_INPUT);
      expect(connectFailureText(zh, code)).toBe(GENERIC_CONNECT);
    }
  );

  it('blames the link only for errors raised by the link itself', () => {
    for (const reason of ['remote-offline', 'remote-invoke-timeout', 'remote-session-lost']) {
      expect(isLinkFailure(new Error(reason))).toBe(true);
      expect(
        isLinkFailure(new Error(`Error invoking remote method 'nodes:invoke': Error: ${reason}`))
      ).toBe(true);
    }
    expect(isLinkFailure(new Error('Window is gone'))).toBe(false);
    expect(isLinkFailure(undefined)).toBe(false);
  });
});
