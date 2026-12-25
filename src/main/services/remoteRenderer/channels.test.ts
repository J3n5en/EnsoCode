import { IPC_CHANNELS } from '@shared/types/ipc';
import { describe, expect, it } from 'vitest';
import { isRemoteChannelAllowed } from './channels';

describe('isRemoteChannelAllowed', () => {
  it('allows ordinary workspace channels', () => {
    for (const ch of [
      IPC_CHANNELS.AGENT_PROMPT,
      IPC_CHANNELS.SETTINGS_READ,
      IPC_CHANNELS.SETTINGS_WRITE_KEY,
      IPC_CHANNELS.FILES_READ,
      // 预览 SKILL.md 只回正文，远端与本机一样可用
      IPC_CHANNELS.ASSETS_SKILL_READ,
      IPC_CHANNELS.TERMINAL_CREATE,
      // 秘书：远端（PWA）与桌面共用同一套状态推送与提案确认
      IPC_CHANNELS.SECRETARY_GET_STATE,
      IPC_CHANNELS.SECRETARY_RESOLVE_PROPOSAL,
      IPC_CHANNELS.SECRETARY_DISMISS_RESULT,
      IPC_CHANNELS.SECRETARY_REFERENCE_CONVERSATIONS,
      IPC_CHANNELS.SECRETARY_SCHEDULES_LIST,
      IPC_CHANNELS.SECRETARY_SCHEDULE_REMOVE,
      IPC_CHANNELS.SECRETARY_GET_PROFILE,
      IPC_CHANNELS.SECRETARY_SAVE_PROFILE,
      IPC_CHANNELS.SECRETARY_RESET_PROFILE,
      IPC_CHANNELS.SECRETARY_SET_AVATAR,
    ]) {
      expect(isRemoteChannelAllowed(ch, false)).toBe(true);
    }
  });

  it('denies host-native and host-desktop side effects', () => {
    for (const ch of [
      IPC_CHANNELS.DIALOG_SELECT_DIRECTORY,
      IPC_CHANNELS.FILES_REVEAL,
      IPC_CHANNELS.FILES_REVEAL_EXTERNAL,
      IPC_CHANNELS.FILES_COPY_PATH,
      // 设置 → Skills 右键「在文件管理器中显示」：同样是在宿主桌面弹 Finder / 资源管理器
      IPC_CHANNELS.ASSETS_SKILL_REVEAL,
      IPC_CHANNELS.PAIR_REVOKE,
      IPC_CHANNELS.PAIR_START,
      IPC_CHANNELS.NOTIFICATION_ACTIVE_SESSION,
      IPC_CHANNELS.NODES_LIST,
      IPC_CHANNELS.NODES_PAIR,
      IPC_CHANNELS.NODES_SWITCH,
      IPC_CHANNELS.DCG_CHECK_UPDATE,
      IPC_CHANNELS.DCG_RULE_STATE,
      IPC_CHANNELS.DCG_RULE_ALLOWED,
      IPC_CHANNELS.DCG_RULE_EXEMPT,
      IPC_CHANNELS.DCG_RULE_REVOKE,
      IPC_CHANNELS.DCG_EXEMPTIONS_LIST,
      IPC_CHANNELS.DCG_EXEMPTIONS_CLEAR,
      IPC_CHANNELS.APP_ICON_SET,
      IPC_CHANNELS.APP_ICON_RESET,
      'computer:anything',
      'browser:navigate',
    ]) {
      expect(isRemoteChannelAllowed(ch, true)).toBe(false);
    }
    expect(isRemoteChannelAllowed(IPC_CHANNELS.EXTENSION_PLUGINS_PICK_AND_STAGE, true)).toBe(false);
    expect(isRemoteChannelAllowed(IPC_CHANNELS.EXTENSION_PLUGINS_ARTIFACT_SAVE, true)).toBe(false);
    expect(isRemoteChannelAllowed(IPC_CHANNELS.EXTENSION_PLUGINS_PICK_PATH, true)).toBe(false);
  });

  it('gives remote the same plugin management as local', () => {
    for (const ch of [
      IPC_CHANNELS.EXTENSION_PLUGINS_STAGE_URL,
      IPC_CHANNELS.EXTENSION_PLUGINS_RESTAGE,
      IPC_CHANNELS.EXTENSION_PLUGINS_CHECK_UPDATES,
      IPC_CHANNELS.EXTENSION_PLUGINS_MARKET_LIST,
      IPC_CHANNELS.EXTENSION_PLUGINS_MARKET_STAGE,
      IPC_CHANNELS.EXTENSION_PLUGINS_MARKET_SET_MIRROR,
      IPC_CHANNELS.EXTENSION_PLUGINS_README,
      IPC_CHANNELS.EXTENSION_PLUGINS_COMMIT,
      IPC_CHANNELS.EXTENSION_PLUGINS_SET_ENABLED,
      IPC_CHANNELS.EXTENSION_PLUGINS_APPROVE_PENDING,
      IPC_CHANNELS.EXTENSION_PLUGINS_UNINSTALL,
      IPC_CHANNELS.EXTENSION_PLUGINS_CONFIG_SET,
      IPC_CHANNELS.EXTENSION_PLUGINS_LOGS,
      IPC_CHANNELS.EXTENSION_PLUGINS_ARTIFACT_DELETE,
    ]) {
      expect(isRemoteChannelAllowed(ch, false)).toBe(true);
    }
  });

  it('lets remote clients update the host, desktop or server alike', () => {
    for (const ch of [
      IPC_CHANNELS.UPDATER_GET_STATE,
      IPC_CHANNELS.UPDATER_CHECK,
      IPC_CHANNELS.UPDATER_DOWNLOAD_UPDATE,
      IPC_CHANNELS.UPDATER_QUIT_AND_INSTALL,
      IPC_CHANNELS.UPDATER_SET_AUTO_UPDATE_ENABLED,
      IPC_CHANNELS.UPDATER_SET_AUTO_RESTART_MODE,
      IPC_CHANNELS.UPDATER_SET_CHANNEL,
      IPC_CHANNELS.UPDATER_RESTART,
    ]) {
      expect(isRemoteChannelAllowed(ch, false)).toBe(true);
    }
    expect(isRemoteChannelAllowed('updater:anythingElse', true)).toBe(false);
    expect(isRemoteChannelAllowed(IPC_CHANNELS.WINDOW_OPEN_DEV_TOOLS, true)).toBe(false);
  });

  it('allows remote browser live streaming channels while keeping native browser:* denied', () => {
    for (const ch of [
      IPC_CHANNELS.BROWSER_LIVE_SUBSCRIBE,
      IPC_CHANNELS.BROWSER_LIVE_UNSUBSCRIBE,
      IPC_CHANNELS.BROWSER_LIVE_ACK,
      IPC_CHANNELS.BROWSER_LIVE_INPUT,
      IPC_CHANNELS.BROWSER_LIVE_LIST_TABS,
    ]) {
      expect(isRemoteChannelAllowed(ch, false)).toBe(true);
    }
    expect(isRemoteChannelAllowed(IPC_CHANNELS.BROWSER_SET_VIEWPORT, true)).toBe(false);
    expect(isRemoteChannelAllowed(IPC_CHANNELS.BROWSER_CLEAR_DATA, true)).toBe(false);
    expect(isRemoteChannelAllowed(IPC_CHANNELS.BROWSER_SET_DEVTOOLS, true)).toBe(false);
  });
});
