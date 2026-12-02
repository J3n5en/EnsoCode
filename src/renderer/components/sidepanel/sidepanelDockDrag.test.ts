/**
 * 面板 tab 条只有在真的升进窗口顶栏行时才是拖拽区：设置页盖住工作区时面板回落到工作区，
 * tab 条虽然被设置页挡住，`-webkit-app-region: drag` 仍会把设置页顶部那一条的点击当成
 * 拖窗口（拖拽区不看遮挡），「插件市场」按钮就落在这一条里点了没反应。
 * 声明必须挂在 data-title-drag（= liftsIntoTitleRow）上，而不是 data-title-row 上。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('./sidepanel-dock.css', import.meta.url)), 'utf8');
const globalsCss = readFileSync(
  fileURLToPath(new URL('../../styles/globals.css', import.meta.url)),
  'utf8'
);
const sidePanelSource = readFileSync(
  fileURLToPath(new URL('./SidePanel.tsx', import.meta.url)),
  'utf8'
);

type Declaration = { selector: string; value: string };

/** 收集所有声明了 -webkit-app-region 的选择器及其取值 */
function appRegionDeclarations(source: string): Declaration[] {
  const declarations: Declaration[] = [];
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const rule of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const declared = /(?:^|[\s;{])-webkit-app-region\s*:\s*([^;]+)/.exec(rule[2]);
    if (!declared) continue;
    const value = declared[1].replace(/!important/, '').trim();
    for (const selector of rule[1].split(',')) {
      const trimmed = selector.trim();
      if (trimmed) declarations.push({ selector: trimmed, value });
    }
  }
  return declarations;
}

describe('侧栏 dock 的窗口拖拽区', () => {
  const declarations = appRegionDeclarations(css);
  const dragSelectors = declarations
    .filter((entry) => entry.value === 'drag')
    .map((entry) => entry.selector);
  const noDragSelectors = declarations
    .filter((entry) => entry.value === 'no-drag')
    .map((entry) => entry.selector);

  it('声明了拖拽区（否则下面几条断言是空转）', () => {
    expect(dragSelectors.length).toBeGreaterThan(0);
  });

  it('拖拽区只跟着 data-title-drag，不跟着 data-title-row', () => {
    for (const selector of dragSelectors) {
      expect(selector).toContain('[data-title-drag]');
      expect(selector).not.toContain('[data-title-row]');
    }
  });

  it('顶栏行的 tab 条与 dock 头部都还在拖拽区覆盖内', () => {
    expect(
      dragSelectors.some((selector) => selector.includes('.dv-tabs-and-actions-container'))
    ).toBe(true);
    expect(dragSelectors.some((selector) => selector.includes('.enso-side-dock-header'))).toBe(
      true
    );
  });

  /**
   * 分组上下分屏后，下面那组的 tab 条在面板中段，不在顶栏行：声明了 drag 就会让中段空白拖动窗口、
   * 也抢掉 dockview 在空白处拖整个分组。drag 只能落在 SidePanelHeaderActions 标了
   * data-title-row-group（= groupPlacement().top）的那条 tab 条上。
   */
  it('分组 tab 条只有带 data-title-row-group 标记的才声明拖拽区', () => {
    const stripSelectors = dragSelectors.filter((selector) =>
      selector.includes('.dv-tabs-and-actions-container')
    );
    expect(stripSelectors.length).toBeGreaterThan(0);
    for (const selector of stripSelectors) {
      expect(selector).toMatch(
        /\.dv-tabs-and-actions-container:has\(\s*\[data-title-row-group\]\s*\)$/
      );
    }
  });

  it('分组 tab 条的标记来自 groupPlacement 的 top，而不是常量', () => {
    expect(sidePanelSource).toMatch(/data-title-row-group=\{[^}]*placement\.top[^}]*\}/);
  });

  it('外层 side-panel 容器不挂 no-drag，避免继承给后面的 GlobalPluginLayer 抹掉顶栏拖拽区', () => {
    // 截到独占一行的 JSX 属性 data-enso="side-panel" 为止：注释里也出现过同一串，按它截会截短、断言空转
    const asideBlock = sidePanelSource
      .match(/<motion\.aside[\s\S]*?^\s*data-enso="side-panel"\s*$/m)?.[0]
      .replace(/\/\/.*$/gm, '');
    expect(asideBlock).toContain('className={cn(');
    expect(asideBlock).not.toMatch(/\bno-drag\b/);
  });

  /**
   * 拖拽区按矩形计算、不看遮挡，也不认事件冒泡：落在 tab 条矩形里的可交互元素只要没声明 no-drag，
   * 点击就会被当成拖窗口。dockview 自己往 tab 条里塞的溢出下拉触发器是 div+svg（不是 button），
   * 溢出列表和分组间 sash 也不是 button，都得逐个豁免。
   */
  it.each([
    ['溢出下拉触发器（tab 放不下时的 >N）', '.dv-tabs-overflow-dropdown-root'],
    ['溢出 tab 列表弹层（在点击处弹出，顶部一截压在 tab 条上）', '.dv-popover-anchor'],
    ['分组间拖动改宽的 sash（顶端 44px 穿过 tab 条）', '.dv-sash'],
  ])('顶栏态 %s 豁免拖窗', (_label, target) => {
    expect(
      noDragSelectors.some(
        (selector) =>
          selector.startsWith('[data-title-row]') &&
          selector.includes('.enso-side-dock') &&
          selector.endsWith(target)
      )
    ).toBe(true);
  });

  it('tab 右键菜单（Portal 到 body，在点击处弹出压住 tab 条）豁免拖窗', () => {
    const globalNoDrag = appRegionDeclarations(globalsCss)
      .filter((entry) => entry.value === 'no-drag')
      .map((entry) => entry.selector);
    expect(globalNoDrag).toContain('[data-slot="context-menu-popup"]');
  });
});
