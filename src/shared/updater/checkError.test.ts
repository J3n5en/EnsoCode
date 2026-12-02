import { describe, expect, it } from 'vitest';
import { CHANNEL_METADATA_MISSING_TEXT, classifyUpdateCheckError } from './checkError';

/** electron-updater 抛出的形状：newError 会带上 code，message 里还有 URL 与 HttpError 栈 */
function channelFileMissing(file = 'latest-mac.yml') {
  return Object.assign(
    new Error(
      `Cannot find ${file} in the latest release artifacts (https://github.com/o/r/releases/download/v1.0.0-beta.1/${file}): HttpError: 404`
    ),
    { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' }
  );
}

describe('检查更新失败的归类', () => {
  it('渠道 yml 404 归成 channel-metadata-missing（Beta 渠道报的是回退后的 latest-mac.yml）', () => {
    expect(classifyUpdateCheckError(channelFileMissing())).toBe('channel-metadata-missing');
    expect(classifyUpdateCheckError(channelFileMissing('beta-mac.yml'))).toBe(
      'channel-metadata-missing'
    );
    expect(classifyUpdateCheckError(channelFileMissing('latest.yml'))).toBe(
      'channel-metadata-missing'
    );
    expect(classifyUpdateCheckError(channelFileMissing('beta-linux.yml'))).toBe(
      'channel-metadata-missing'
    );
  });

  it('错误码丢了也按原文识别（跨进程或只拿到 message 时）', () => {
    const message =
      'Cannot find latest-mac.yml in the latest release artifacts (https://example.com/x): 404';
    expect(classifyUpdateCheckError(new Error(message))).toBe('channel-metadata-missing');
    expect(classifyUpdateCheckError(message)).toBe('channel-metadata-missing');
  });

  it('别的网络与解析错误不归类，保持原文展示', () => {
    expect(classifyUpdateCheckError(new Error('net::ERR_INTERNET_DISCONNECTED'))).toBeNull();
    expect(classifyUpdateCheckError(new Error('Cannot parse releases feed: bad xml'))).toBeNull();
    expect(classifyUpdateCheckError(new Error('No published versions on GitHub'))).toBeNull();
    expect(classifyUpdateCheckError(null)).toBeNull();
    expect(classifyUpdateCheckError(undefined)).toBeNull();
    expect(classifyUpdateCheckError(42)).toBeNull();
    expect(classifyUpdateCheckError({ message: 1234 })).toBeNull();
  });

  it('可读说明是给渲染层翻译的英文原文', () => {
    expect(CHANNEL_METADATA_MISSING_TEXT).toMatch(/^Update checks are temporarily unavailable/);
  });
});
