import { describe, expect, it } from 'vitest';
import { assertAllowedCdpMethod } from './cdpPolicy';

describe('assertAllowedCdpMethod', () => {
  it('allows debug/read methods', () => {
    for (const method of [
      'Runtime.evaluate',
      'DOM.getDocument',
      'CSS.getComputedStyleForNode',
      'Profiler.start',
      'Performance.getMetrics',
      'Log.enable',
      'Network.enable',
      'Page.captureScreenshot',
      'Page.addScriptToEvaluateOnNewDocument',
    ]) {
      expect(() => assertAllowedCdpMethod(method)).not.toThrow();
    }
  });

  // 真机验证：不先 Page.enable，addScriptToEvaluateOnNewDocument 会成功返回但脚本不执行
  it('allows Page.enable and the display/CPU emulation methods', () => {
    for (const method of [
      'Page.enable',
      'Emulation.setDeviceMetricsOverride',
      'Emulation.clearDeviceMetricsOverride',
      'Emulation.setEmulatedMedia',
      'Emulation.setCPUThrottlingRate',
    ]) {
      expect(() => assertAllowedCdpMethod(method)).not.toThrow();
    }
    for (const method of ['Emulation.setGeolocationOverride', 'Emulation.setUserAgentOverride']) {
      expect(() => assertAllowedCdpMethod(method)).toThrow(/not allowed/i);
    }
  });

  it('rejects methods outside the explicit allowlist', () => {
    for (const method of [
      'Fetch.enable',
      'DOMSnapshot.captureSnapshot',
      'Page.getResourceContent',
      'Network.getResponseBody',
      'RuntimeDefinitelyFake.evaluate',
    ]) {
      expect(() => assertAllowedCdpMethod(method)).toThrow(/not allowed.*allowlist/i);
    }
  });

  it('denies input, cookies, navigation, and target control', () => {
    for (const method of [
      'Input.dispatchMouseEvent',
      'Input.insertText',
      'Browser.getVersion',
      'Storage.clearDataForOrigin',
      'Network.setCookie',
      'Network.clearBrowserCookies',
      'Page.navigate',
      'DOM.setFileInputFiles',
      'Target.createTarget',
    ]) {
      expect(() => assertAllowedCdpMethod(method)).toThrow(/not allowed/i);
    }
  });

  it('points Page.reload at browser_reload', () => {
    expect(() => assertAllowedCdpMethod('Page.reload')).toThrow(/browser_reload/);
  });

  // 所有会话共用同一个浏览器分区：任何 cookie 读写方法都能导出/篡改全部站点的登录态（含 HttpOnly）
  it('denies every Network cookie read/write method', () => {
    for (const method of [
      'Network.getAllCookies',
      'Network.getCookies',
      'Network.setCookies',
      'Network.setCookie',
      'Network.deleteCookies',
    ]) {
      expect(() => assertAllowedCdpMethod(method)).toThrow(/not allowed/i);
    }
  });
});
