const ALLOWED_PREFIXES = ['Runtime.', 'DOM.', 'CSS.', 'Profiler.', 'Performance.', 'Log.'];

const ALLOWED_EXACT = new Set([
  'Network.enable',
  // addScriptToEvaluateOnNewDocument 只有先 Page.enable 才会真的执行
  'Page.enable',
  'Page.captureScreenshot',
  'Page.addScriptToEvaluateOnNewDocument',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.clearDeviceMetricsOverride',
  'Emulation.setEmulatedMedia',
  'Emulation.setCPUThrottlingRate',
]);

/** 工具描述和拒绝文案共用，给模型看 */
export const CDP_ALLOWED_SUMMARY = [
  ...ALLOWED_PREFIXES.map((prefix) => `${prefix}*`),
  ...ALLOWED_EXACT,
].join(', ');

const DENY_PREFIX = [
  'Input.',
  'Browser.',
  'Storage.',
  'SystemInfo.',
  'Target.',
  'Tethering.',
  'PWA.',
  'Cast.',
  'Inspector.',
];

const DENY_EXACT = new Set([
  'Network.setCookie',
  'Network.deleteCookies',
  'Network.clearBrowserCookies',
  'Network.clearBrowserCache',
  'Page.navigate',
  'Page.reload',
  'Page.navigateToHistoryEntry',
  'Page.setDownloadBehavior',
  'DOM.setFileInputFiles',
]);

const DENIED_HINTS: Record<string, string> = {
  'Page.navigate': 'Use browser_navigate instead.',
  'Page.reload': 'Use browser_reload instead (pass ignoreCache: true for a hard reload).',
};

/**
 * Network 域里所有读写 cookie 的方法（getAllCookies / getCookies / setCookies 等）一律拒绝：
 * 浏览器分区被所有会话共用，放行任意一个都能导出或篡改全部站点的登录态（含 HttpOnly）。
 */
function isNetworkCookieMethod(name: string): boolean {
  return name.startsWith('Network.') && /cookie/i.test(name);
}

/**
 * 显式白名单：只放行调试域和少数 Page/Network/Emulation 方法，
 * 不给点击/Cookie/导航/标签管理；未列出的方法默认拒绝。
 */
export function assertAllowedCdpMethod(method: string): void {
  const name = method.trim();
  if (!name || !/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(name)) {
    throw new Error(`Invalid CDP method: ${method}`);
  }
  if (
    DENY_EXACT.has(name) ||
    DENY_PREFIX.some((prefix) => name.startsWith(prefix)) ||
    isNetworkCookieMethod(name)
  ) {
    const hint =
      DENIED_HINTS[name] ??
      'Use dedicated browser tools for click/type/navigate/reload; cookies, downloads, and tab control are denied.';
    throw new Error(`CDP method ${name} is not allowed. ${hint}`);
  }
  const allowed =
    ALLOWED_EXACT.has(name) || ALLOWED_PREFIXES.some((prefix) => name.startsWith(prefix));
  if (!allowed) {
    throw new Error(
      `CDP method ${name} is not allowed (not in the allowlist). Allowed: ${CDP_ALLOWED_SUMMARY}.`
    );
  }
}
