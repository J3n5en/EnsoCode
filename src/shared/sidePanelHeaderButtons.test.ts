import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIDE_PANEL_HEADER_BUTTONS,
  isSidePanelHeaderButtonId,
  isSidePanelHeaderButtonPinned,
  moveSidePanelHeaderButton,
  parseSidePanelPluginHeaderKey,
  pinSidePanelHeaderButton,
  reorderSidePanelHeaderButton,
  type SidePanelHeaderButtonsSettings,
  sanitizeSidePanelHeaderButtons,
  sidePanelPluginHeaderKey,
  unpinSidePanelHeaderButton,
} from './sidePanelHeaderButtons';

const pluginKey = sidePanelPluginHeaderKey('com.example.notes', 'board');

describe('sidePanelHeaderButtons 配置', () => {
  it('默认不固定任何按钮', () => {
    expect(DEFAULT_SIDE_PANEL_HEADER_BUTTONS).toEqual({ pinned: [] });
    expect(sanitizeSidePanelHeaderButtons(undefined)).toEqual({ pinned: [] });
    expect(sanitizeSidePanelHeaderButtons({ pinned: 'files' })).toEqual({ pinned: [] });
    expect(sanitizeSidePanelHeaderButtons([])).toEqual({ pinned: [] });
  });

  it('sanitize 过滤非法项与重复项并保留顺序', () => {
    expect(
      sanitizeSidePanelHeaderButtons({
        pinned: [
          'files',
          'changes',
          'files',
          'https://evil.example/icon.png',
          'plugin:only',
          'plugin:com.example.notes:board',
          'plugin:com.example.notes:board',
          'plugin:com.example.notes:../x',
          123,
          null,
          'workflow',
        ],
      })
    ).toEqual({ pinned: ['files', 'changes', pluginKey, 'workflow'] });
  });

  it('传入可用插件视图集合时过滤已卸载/不存在的插件视图', () => {
    const available = new Set<string>([pluginKey]);
    expect(
      sanitizeSidePanelHeaderButtons(
        {
          pinned: [
            'files',
            'plugin:com.example.mail:inbox',
            pluginKey,
            'plugin:com.example.notes:missing',
          ],
        },
        available
      )
    ).toEqual({ pinned: ['files', pluginKey] });
  });

  it('解析合法插件键并拒绝非法格式', () => {
    expect(parseSidePanelPluginHeaderKey(pluginKey)).toEqual({
      pluginId: 'com.example.notes',
      viewId: 'board',
    });
    expect(isSidePanelHeaderButtonId('terminal')).toBe(true);
    expect(isSidePanelHeaderButtonId('plugin:com.example.notes:board')).toBe(true);
    expect(isSidePanelHeaderButtonId('plugin:notes:board')).toBe(false);
    expect(isSidePanelHeaderButtonId('plugin:com.example.notes')).toBe(false);
    expect(isSidePanelHeaderButtonId('plugin:com.example.notes:Board')).toBe(false);
  });

  it('pin / unpin 保持顺序且幂等', () => {
    let settings: SidePanelHeaderButtonsSettings = { pinned: [] };
    settings = pinSidePanelHeaderButton(settings, 'files');
    settings = pinSidePanelHeaderButton(settings, 'changes');
    expect(isSidePanelHeaderButtonPinned(settings, 'files')).toBe(true);
    expect(settings.pinned).toEqual(['files', 'changes']);
    expect(pinSidePanelHeaderButton(settings, 'files')).toBe(settings);

    settings = unpinSidePanelHeaderButton(settings, 'files');
    expect(settings.pinned).toEqual(['changes']);
    expect(unpinSidePanelHeaderButton(settings, 'files')).toBe(settings);
  });

  it('顺序可调：上移 / 下移 / 指定下标，越界保持原样', () => {
    const base: SidePanelHeaderButtonsSettings = {
      pinned: ['terminal', 'changes', 'files'],
    };
    expect(moveSidePanelHeaderButton(base, 'files', -1).pinned).toEqual([
      'terminal',
      'files',
      'changes',
    ]);
    expect(moveSidePanelHeaderButton(base, 'terminal', 1).pinned).toEqual([
      'changes',
      'terminal',
      'files',
    ]);
    expect(moveSidePanelHeaderButton(base, 'terminal', -1)).toBe(base);
    expect(moveSidePanelHeaderButton(base, 'files', 1)).toBe(base);
    expect(reorderSidePanelHeaderButton(base, 'terminal', 2).pinned).toEqual([
      'changes',
      'files',
      'terminal',
    ]);
    expect(reorderSidePanelHeaderButton(base, 'terminal', 9)).toBe(base);
    expect(reorderSidePanelHeaderButton(base, 'terminal', 0)).toBe(base);
    expect(reorderSidePanelHeaderButton(base, 'files', Number.NaN)).toBe(base);
    expect(reorderSidePanelHeaderButton(base, 'files', 0.5)).toBe(base);
    expect(reorderSidePanelHeaderButton(base, 'files', Number.POSITIVE_INFINITY)).toBe(base);
  });
});
