import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type HeaderActionLayout,
  headerActionHideSequence,
  resolveVisibleHeaderActions,
} from './sidePanelHeaderOverflow';

const action = (
  id: string,
  tier: HeaderActionLayout['tier'],
  width = 24,
  hideRank?: number
): HeaderActionLayout => ({ id, tier, width, hideRank });

describe('顶栏动作隐藏顺序', () => {
  it('先隐藏次级工具，再隐藏核心按钮，核心按钮按 hideRank 决定先后', () => {
    const actions = [
      action('new-tab', 'core', 24, 1),
      action('secondary-x', 'secondary'),
      action('fullscreen', 'core', 24, 0),
      action('toggle-panel', 'core', 32, 2),
    ];
    expect(headerActionHideSequence(actions).map((entry) => entry.id)).toEqual([
      'secondary-x',
      'fullscreen',
      'new-tab',
      'toggle-panel',
    ]);
  });

  it('同一 tier 内未指定 hideRank 时也从右往左隐藏', () => {
    const actions = [action('a', 'secondary'), action('b', 'secondary'), action('c', 'secondary')];
    expect(headerActionHideSequence(actions).map((entry) => entry.id)).toEqual(['c', 'b', 'a']);
  });
});

describe('按容器宽度黑名单式隐藏（不挤压不换行）', () => {
  const actions = [
    action('new-tab', 'core', 24, 1),
    action('secondary-x', 'secondary'),
    action('fullscreen', 'core', 24, 0),
    action('toggle-panel', 'core', 32, 2),
  ];
  const gap = 2;
  // 24*3 + 32 + 3*2 = 110
  const fullWidth = 110;

  it('宽度足够时全部显示', () => {
    expect(resolveVisibleHeaderActions({ availableWidth: fullWidth, actions, gap })).toEqual(
      actions.map((entry) => entry.id)
    );
  });

  it('宽度不足时先隐藏次级工具按钮', () => {
    expect(resolveVisibleHeaderActions({ availableWidth: fullWidth - 1, actions, gap })).toEqual(
      actions.filter((entry) => entry.id !== 'secondary-x').map((entry) => entry.id)
    );
  });

  it('继续收窄隐藏次级工具后，最后才动核心按钮', () => {
    // 收窄到 109：隐藏 secondary-x，剩 new-tab + fullscreen + toggle = 24+24+32+2*2 = 84
    const afterSecondary = resolveVisibleHeaderActions({ availableWidth: 109, actions, gap });
    expect(afterSecondary).toEqual(['new-tab', 'fullscreen', 'toggle-panel']);
    // 核心宽度: new-tab 24 + fullscreen 24 + toggle 32 + 2*2 = 84
    expect(resolveVisibleHeaderActions({ availableWidth: 84, actions, gap })).toEqual([
      'new-tab',
      'fullscreen',
      'toggle-panel',
    ]);
    // 收窄到 83：核心内部先隐藏 fullscreen(rank 0)，再隐藏 new-tab(rank 1)，最后 toggle(rank 2)
    expect(resolveVisibleHeaderActions({ availableWidth: 83, actions, gap })).toEqual([
      'new-tab',
      'toggle-panel',
    ]);
    expect(resolveVisibleHeaderActions({ availableWidth: 58, actions, gap })).toEqual([
      'new-tab',
      'toggle-panel',
    ]);
    expect(resolveVisibleHeaderActions({ availableWidth: 57, actions, gap })).toEqual([
      'toggle-panel',
    ]);
    expect(resolveVisibleHeaderActions({ availableWidth: 32, actions, gap })).toEqual([
      'toggle-panel',
    ]);
    expect(resolveVisibleHeaderActions({ availableWidth: 31, actions, gap })).toEqual([]);
  });

  it('可见宽度始终不超过容器，且随宽度变窄单调减少', () => {
    let previousCount = Infinity;
    for (let availableWidth = fullWidth; availableWidth >= 0; availableWidth -= 1) {
      const visible = resolveVisibleHeaderActions({ availableWidth, actions, gap });
      const width = visible.reduce((sum, id) => {
        const match = actions.find((entry) => entry.id === id)!;
        return sum + match.width;
      }, 0);
      const withGaps = visible.length === 0 ? 0 : width + gap * (visible.length - 1);
      expect(withGaps).toBeLessThanOrEqual(availableWidth);
      expect(visible.length).toBeLessThanOrEqual(previousCount);
      previousCount = visible.length;
    }
  });
});

describe('平台顶栏安全占位契约', () => {
  const source = readFileSync(fileURLToPath(new URL('./SidePanel.tsx', import.meta.url)), 'utf8');
  const appSource = readFileSync(fileURLToPath(new URL('../../App.tsx', import.meta.url)), 'utf8');

  it('只在 Windows 顶栏右上角组渲染原生窗口按钮安全占位，并按 caption 宽 - 已有右内缩计算', () => {
    expect(source).toMatch(/titleRow && topRight && windows/);
    expect(source).toContain('data-header-caption-spacer');
    expect(source).toContain('nativeCaptionWidthCss()} - 8px');
  });

  it('Linux 继续保持独立卡片（不升进顶栏），macOS 无右侧原生按钮', () => {
    expect(appSource).toMatch(
      /chromeKind === 'mac' \|\| chromeKind === 'windows' \|\| chromeKind === 'web'/
    );
    expect(appSource).not.toMatch(
      /chromeKind === 'mac' \|\| chromeKind === 'windows' \|\| chromeKind === 'linux'/
    );
  });
});
