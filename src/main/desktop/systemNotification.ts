import { execFile } from 'node:child_process';
import { app, Notification, type NotificationAction } from 'electron';
import { isVerifyLaunch } from '../windows/verifyLaunch';

declare global {
  /** 验收实例拦下的系统通知，脚本经 CDP 在主进程里读 */
  var __ensoVerifyNotifications: { title: string; body: string }[] | undefined;
}

export interface SystemNotificationOptions {
  title: string;
  body: string;
  icon?: string;
  /** 交互式通知的操作按钮（如 Allow / Deny） */
  actions?: NotificationAction[];
  /** 平台支持时启用内联回复输入框（macOS / Windows） */
  hasReply?: boolean;
  /** 内联回复输入框占位文案 */
  replyPlaceholder?: string;
  /** macOS 通知关闭按钮自定义文案 */
  closeButtonText?: string;
  /** 未打包的 mac 改走 osascript（未签名 app 的原生通知会被系统静默丢弃） */
  osascriptWhenUnsigned?: boolean;
}

/** Electron Notification 仅在 macOS 与 Windows 支持内联 reply 输入 */
export function supportsNotificationReply(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' || platform === 'win32';
}

/**
 * 本机系统通知的唯一出口。验收实例（ENSO_VERIFY=1、未打包）一条都不发，只记进
 * globalThis.__ensoVerifyNotifications。返回原生通知对象；走 osascript 或被拦下时返回 null。
 */
export function showSystemNotification(options: SystemNotificationOptions): Notification | null {
  const { title, body, icon, actions, hasReply, replyPlaceholder, closeButtonText } = options;
  if (isVerifyLaunch()) {
    globalThis.__ensoVerifyNotifications ??= [];
    globalThis.__ensoVerifyNotifications.push({ title, body });
    return null;
  }
  if (options.osascriptWhenUnsigned && process.platform === 'darwin' && !app.isPackaged) {
    const safeBody = body.replace(/[\\"]/g, ' ');
    const safeTitle = title.replace(/[\\"]/g, ' ');
    execFile('osascript', ['-e', `display notification "${safeBody}" with title "${safeTitle}"`]);
    return null;
  }
  if (!Notification.isSupported()) return null;
  const replyEnabled = hasReply === true && supportsNotificationReply();
  const notification = new Notification({
    title,
    body,
    silent: false,
    ...(icon ? { icon } : {}),
    ...(actions?.length ? { actions } : {}),
    ...(replyEnabled ? { hasReply: true } : {}),
    ...(replyEnabled && replyPlaceholder ? { replyPlaceholder } : {}),
    ...(closeButtonText ? { closeButtonText } : {}),
  });
  notification.show();
  return notification;
}
