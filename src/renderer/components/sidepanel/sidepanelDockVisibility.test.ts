// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

/**
 * 设置页盖住工作区时，工作区整层 visibility:hidden（Tailwind invisible）。dockview 给当前视图挂
 * 状态类 `visible`，和 Tailwind 的 `.visible { visibility: visible }` 工具类同名；背景图模式下
 * 设置页面板底色 alpha 为 0，右侧面板内容一旦重新可见就会透到设置页上。
 */
// jsdom 环境下全局 URL 换成了 jsdom 的实现，路径一律走 node:path
const DOCK_CSS = path.join(import.meta.dirname, 'sidepanel-dock.css');
const resolve = createRequire(DOCK_CSS).resolve;

/** Tailwind 真实产出的 visible / invisible 工具类，去掉 @layer 包装（不分层比 utilities 层更强，测试只会更严） */
async function tailwindUtilities(): Promise<string> {
  const compiler = await compile('@import "tailwindcss/utilities";', {
    base: DOCK_CSS,
    loadStylesheet: async (id) => {
      const file = resolve(`${id}.css`);
      return { path: file, base: file, content: readFileSync(file, 'utf8') };
    },
  });
  const css = compiler.build(['visible', 'invisible']);
  const rules = css.match(/\.(?:in)?visible\s*\{[^}]*\}/g) ?? [];
  expect(rules).toHaveLength(2);
  return rules.join('\n');
}

async function render(outer: string) {
  document.head.innerHTML = `<style>${await tailwindUtilities()}</style>
    <style>${readFileSync(DOCK_CSS, 'utf8')}</style>`;
  document.body.innerHTML = `<div class="${outer}"><div class="enso-side-dock"><div class="dv-view visible">
    <span id="content">还没有标签页</span>
  </div></div></div>`;
  return getComputedStyle(document.getElementById('content') as Element).visibility;
}

describe('右侧面板 dockview 视图的可见性', () => {
  it('外层 invisible 时，dockview 标记为 visible 的视图及其内容仍不可见', async () => {
    expect(await render('invisible')).toBe('hidden');
  });

  it('外层可见时，dockview 视图照常显示', async () => {
    expect(await render('')).toBe('visible');
  });
});
