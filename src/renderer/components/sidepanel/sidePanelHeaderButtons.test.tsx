// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  SidePanelHeaderBuiltinId,
  SidePanelHeaderButtonsSettings,
} from '@shared/sidePanelHeaderButtons';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginViewRef } from '../../plugins/viewBridge';
import {
  buildPinnedSidePanelHeaderTargets,
  type SidePanelHeaderButtonOpeners,
  SidePanelPinnedHeaderButton,
} from './sidePanelHeaderButtons';
import { headerActionHideSequence } from './sidePanelHeaderOverflow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pluginView: PluginViewRef = {
  pluginId: 'com.example.notes',
  pluginName: 'Notes',
  id: 'board',
  title: 'Notes board',
  entry: 'views/board.html',
};

function makeOpeners(): SidePanelHeaderButtonOpeners {
  return {
    openTerminal: vi.fn(),
    openChanges: vi.fn(),
    openFiles: vi.fn(),
    openArtifacts: vi.fn(),
    openBrowser: vi.fn(),
    openBtw: vi.fn(),
    openWorkflow: vi.fn(),
    openSecretary: vi.fn(),
    openPluginView: vi.fn(),
  };
}

const availableBuiltins = new Set<SidePanelHeaderBuiltinId>([
  'terminal',
  'changes',
  'files',
  'artifacts',
  'browser',
  'btw',
  'workflow',
  'secretary',
] as const);

const t = (key: string) => `t:${key}`;

describe('buildPinnedSidePanelHeaderTargets', () => {
  it('默认不 pin 时不显示任何按钮', () => {
    const targets = buildPinnedSidePanelHeaderTargets({
      settings: { pinned: [] },
      t,
      availableBuiltins,
      pluginViews: [pluginView],
      openers: makeOpeners(),
    });
    expect(targets).toEqual([]);
  });

  it('按 pinned 顺序生成目标，点击调用对应打开逻辑', () => {
    const openers = makeOpeners();
    const settings: SidePanelHeaderButtonsSettings = {
      pinned: ['files', 'changes', 'plugin:com.example.notes:board', 'terminal'],
    };
    const targets = buildPinnedSidePanelHeaderTargets({
      settings,
      t,
      availableBuiltins,
      pluginViews: [pluginView],
      openers,
    });
    expect(targets.map((target) => target.id)).toEqual([
      'files',
      'changes',
      'plugin:com.example.notes:board',
      'terminal',
    ]);
    expect(targets.map((target) => target.label)).toEqual([
      't:Files',
      't:Changes',
      'Notes board',
      't:Terminal',
    ]);
    targets[0]?.onClick();
    targets[1]?.onClick();
    targets[2]?.onClick();
    targets[3]?.onClick();
    expect(openers.openFiles).toHaveBeenCalledTimes(1);
    expect(openers.openChanges).toHaveBeenCalledTimes(1);
    expect(openers.openPluginView).toHaveBeenCalledWith(pluginView);
    expect(openers.openTerminal).toHaveBeenCalledTimes(1);
  });

  it('过滤当前不可用的内置面板与已卸载的插件视图', () => {
    const targets = buildPinnedSidePanelHeaderTargets({
      settings: {
        pinned: ['browser', 'plugin:com.example.notes:board', 'plugin:com.example.gone:view'],
      },
      t,
      availableBuiltins: new Set<SidePanelHeaderBuiltinId>(['files']),
      pluginViews: [],
      openers: makeOpeners(),
    });
    expect(targets).toEqual([]);
  });

  it('秘书按钮优先使用自定义秘书名作为标签', () => {
    const targets = buildPinnedSidePanelHeaderTargets({
      settings: { pinned: ['secretary'] },
      t,
      availableBuiltins: new Set<SidePanelHeaderBuiltinId>(['secretary']),
      pluginViews: [],
      openers: makeOpeners(),
      secretaryLabel: '小秘',
    });
    expect(targets).toHaveLength(1);
    expect(targets[0]?.label).toBe('小秘');
  });
});

describe('SidePanelPinnedHeaderButton', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('只显示图标，保留 title 与 aria-label，点击触发打开', async () => {
    const onClick = vi.fn();
    await act(async () => {
      root.render(
        <SidePanelPinnedHeaderButton
          id="files"
          label="Files"
          icon={<svg data-test-icon />}
          onClick={onClick}
        />
      );
    });
    const button = container.querySelector('button');
    expect(button?.getAttribute('aria-label')).toBe('Files');
    expect(button?.getAttribute('title')).toBe('Files');
    expect(button?.getAttribute('data-pinned-header-button')).toBe('files');
    expect(button?.textContent).toBe('');
    expect(button?.querySelector('[data-test-icon]')).not.toBeNull();
    await act(async () => button?.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('顶栏 pin 按钮档位', () => {
  it('归 secondary 档，窄宽时先于 core 隐藏', () => {
    const sequence = headerActionHideSequence([
      { id: 'new-tab', tier: 'core', hideRank: 1, width: 24 },
      { id: 'pinned:files', tier: 'secondary', width: 24 },
      { id: 'pinned:changes', tier: 'secondary', width: 24 },
      { id: 'fullscreen', tier: 'core', hideRank: 0, width: 24 },
      { id: 'toggle-panel', tier: 'core', hideRank: 2, width: 32 },
    ]);
    expect(sequence.slice(0, 2).map((action) => action.id)).toEqual([
      'pinned:changes',
      'pinned:files',
    ]);
    expect(sequence.slice(2).every((action) => action.tier === 'core')).toBe(true);
  });

  it('SidePanel 把 pin 的面板按钮以 secondary 档接入动作排', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/renderer/components/sidepanel/SidePanel.tsx'),
      'utf8'
    );
    expect(source).toMatch(/pinnedHeaderTargets\.map[\s\S]*?tier: 'secondary'/);
    expect(source).toMatch(/openTerminal:\s*\(\)\s*=>\s*addTerminalPanel\([^;]*?,\s*group\)/);
    expect(source).toMatch(/openBtw:\s*\(\)\s*=>\s*addBtwPanel\([^;]*?,\s*group\)/);
    expect(source).toMatch(/secretaryLabel:\s*secretaryName/);
  });
});
