import type { RemoteScreenInputErrorCode } from '@shared/computer/remoteScreen';

/** offline 由手机端判断，其余原因都来自电脑端的检查结果；新版电脑可能带来不认识的码 */
export type ScreenFailureCode = RemoteScreenInputErrorCode | 'offline' | (string & {});

export const HOST_LOCKED_TEXT = 'The computer is locked. The picture returns once it is unlocked';

type Translate = (key: string) => string;

const LINK_ERROR = /\bremote-(?:offline|invoke-timeout|session-lost|frame-closed)\b/;

/** 链路自己报的错；电脑端处理时抛出的错不算 */
export function isLinkFailure(error: unknown): boolean {
  return LINK_ERROR.test(error instanceof Error ? error.message : String(error));
}

function linkFailureText(t: Translate): string {
  return t(
    'The connection to the computer dropped. Check your network, then retry the last action'
  );
}

export function inputFailureText(t: Translate, code: ScreenFailureCode | undefined): string {
  switch (code) {
    case 'accessibility':
      return t(
        'The Mac has not granted EnsoCode Accessibility. Allow it there in System Settings → Privacy & Security → Accessibility, and restart EnsoCode if it still fails'
      );
    case 'screen-locked':
      return t('The computer is locked. Unlock it before you continue');
    case 'disabled':
      return t(
        'Enable "Allow remote screen control" in EnsoCode Settings → Devices on the remote computer first.'
      );
    case 'sensitive-target':
      return t(
        "Password and system security windows can't be controlled remotely. Use the computer directly"
      );
    case 'offline':
      return linkFailureText(t);
    default:
      return t("That didn't reach the remote computer. Please try again");
  }
}

export function connectFailureText(t: Translate, code: ScreenFailureCode | undefined): string {
  switch (code) {
    case 'offline':
      return linkFailureText(t);
    case 'busy':
      return t('Another task is using the mouse and keyboard. Wait for it to finish, then retry');
    case 'unsupported':
      return t('Remote screen control is only available on the desktop app.');
    default:
      return t('The remote screen could not be opened. Please retry');
  }
}

/** 缺屏幕录制权限另有一页说明怎么开 */
export function resumeFailureText(t: Translate, detail: string | undefined): string {
  return detail === 'source-not-found'
    ? t(
        'The computer is unlocked, but the display or window you were viewing is gone. Reconnect to see the main display'
      )
    : t('The computer is unlocked, but its picture could not be restored. Please reconnect');
}
