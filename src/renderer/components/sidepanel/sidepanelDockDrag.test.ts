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
const sidePanelSource = readFileSync(
  fileURLToPath(new URL('./SidePanel.tsx', import.meta.url)),
  'utf8'
);

type Declaration = { selector: string; value: string };

/** 收集所有声明了 -webkit-app-region 的选择器及其取值 */
function appRegionDeclarations(): Declaration[] {
  const declarations: Declaration[] = [];
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const body = rule[2].replace(/\/\*[\s\S]*?\*\//g, '');
    const declared = /(?:^|[\s;{])-webkit-app-region\s*:\s*([^;]+)/.exec(body);
    if (!declared) continue;
    const value = declared[1].trim();
    for (const selector of rule[1].replace(/\/\*[\s\S]*?\*\//g, '').split(',')) {
      const trimmed = selector.trim();
      if (trimmed) declarations.push({ selector: trimmed, value });
    }
  }
  return declarations;
}

describe('侧栏 dock 的窗口拖拽区', () => {
  const declarations = appRegionDeclarations();
  const dragSelectors = declarations
    .filter((entry) => entry.value === 'drag')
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

  it('外层 side-panel 容器不挂 no-drag，避免继承给后面的 GlobalPluginLayer 抹掉顶栏拖拽区', () => {
    const asideBlock = sidePanelSource.match(
      /<motion\.aside[\s\S]*?data-enso="side-panel"[\s\S]*?>/
    )?.[0];
    expect(asideBlock).toBeTruthy();
    expect(asideBlock).not.toMatch(/['"`][^'"`]*\bno-drag\b[^'"`]*['"`]/);
  });
});
