import type { UpdateCheckErrorKind } from '@shared/types/updater';

/** 渠道元数据取不到时给用户的说明（英文原文即 i18n key，渲染层按语言翻译） */
export const CHANNEL_METADATA_MISSING_TEXT =
  'Update checks are temporarily unavailable: the newest build may still be publishing, or it has no update files for your platform. It retries automatically; you can also switch the update channel.';

/** electron-updater 的 GitHub / GitLab provider 取不到渠道 yml 时的错误码 */
const CHANNEL_FILE_NOT_FOUND_CODE = 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND';
/**
 * 错误码丢失时的兜底识别（跨进程或测试里只拿到 message）。
 * 原文形如 `Cannot find latest-mac.yml in the latest release artifacts (https://…): HttpError: 404`。
 * 预发布 Release 只带 beta*.yml，所以 Beta 渠道最终报的是回退后的 latest*.yml，文件名不能用来判断渠道。
 */
const CHANNEL_FILE_MISSING_TEXT = /Cannot find [\w.-]+\.yml in the latest release/i;

/** 把 electron-updater 的异常归类成可翻译的原因；无法归类返回 null（保持原文展示） */
export function classifyUpdateCheckError(error: unknown): UpdateCheckErrorKind | null {
  if (typeof error === 'string') {
    return CHANNEL_FILE_MISSING_TEXT.test(error) ? 'channel-metadata-missing' : null;
  }
  if (!error || typeof error !== 'object') return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === CHANNEL_FILE_NOT_FOUND_CODE) return 'channel-metadata-missing';
  return typeof message === 'string' && CHANNEL_FILE_MISSING_TEXT.test(message)
    ? 'channel-metadata-missing'
    : null;
}
