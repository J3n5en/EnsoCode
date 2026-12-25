import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { compile } from 'tailwindcss';
import { beforeAll, describe, expect, it } from 'vitest';
import uiFontScale from '../renderer/styles/uiFontScale';

const RENDERER = path.resolve(__dirname, '../renderer');
const STYLES = path.join(RENDERER, 'styles');

/** 绕过 text-[Npx] 直接写死字号的文件。新增前先确认这段文字确实不该跟随「界面字号」；画布绘制不在检查范围 */
const FIXED_FONT_SIZE_ALLOWLIST: Record<string, string> = {
  'components/chat/htmlViz.ts': '沙箱 iframe 内的图表默认字号，导出尺寸依赖它',
};

const FIXED_FONT_SIZE = [
  /font-size:\s*[\d.]+px/,
  /\bfont:\s*[^;'"`]*\d+px/,
  /\bfontSize:\s*['"`]?[\d.]+/,
  /\btext-\[[^\]]+\]\/\[[\d.]+px\]/,
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(tsx?|css)$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => !/\.test\.tsx?$/.test(file));
}

const sources = files(RENDERER).map((file) => ({
  rel: path.relative(RENDERER, file).replaceAll('\\', '/'),
  source: readFileSync(file, 'utf8'),
}));

let build: (candidates: string[]) => string;

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const compiler = await compile(readFileSync(path.join(STYLES, 'globals.css'), 'utf8'), {
    base: STYLES,
    loadStylesheet: async (id, base) => {
      const file =
        id === 'tailwindcss' ? require.resolve('tailwindcss/index.css') : path.resolve(base, id);
      return { path: file, base: path.dirname(file), content: readFileSync(file, 'utf8') };
    },
    loadModule: async (id, base) => {
      expect(id).toBe('./uiFontScale.ts');
      return { path: path.resolve(base, id), base, module: uiFontScale };
    },
  });
  build = (candidates) => compiler.build(candidates);
});

/** 权重相同，后写的声明生效 */
function declared(candidate: string, property: string): string | undefined {
  const selector = `.${candidate.replace(/[^\w-]/g, '\\$&')} {`;
  return build([candidate])
    .split(selector)
    .slice(1)
    .flatMap((rule) => [
      ...rule.slice(0, rule.indexOf('}')).matchAll(new RegExp(`\\s${property}: ([^;]+);`, 'g')),
    ])
    .at(-1)?.[1];
}

describe('界面字号', () => {
  it.each([
    ['text-[13px]', 'font-size', 'calc(13 * var(--ui-px))'],
    ['text-[11.5px]', 'font-size', 'calc(11.5 * var(--ui-px))'],
    ['text-[length:12px]', 'font-size', 'calc(12 * var(--ui-px))'],
    ['text-[13px]/5', 'font-size', 'calc(13 * var(--ui-px))'],
    ['text-[13px]!', 'font-size', 'calc(13 * var(--ui-px)) !important'],
    ['leading-[18px]', 'line-height', 'calc(18 * var(--ui-px))'],
    ['text-[0.75rem]', 'font-size', '0.75rem'],
    ['leading-[1.6]', 'line-height', '1.6'],
    ['text-(length:--chat-body-size)', 'font-size', 'var(--chat-body-size)'],
  ])('%s 编译为 %s: %s', (candidate, property, expected) => {
    expect(declared(candidate, property)).toBe(expected);
  });

  it('--ui-px 在默认界面字号下等于 1px', () => {
    const css = build([]);
    const base = /--font-size-base: (\d+)px;/.exec(css)?.[1];
    expect(css).toContain(`--ui-px: calc(var(--font-size-base) / ${base});`);
  });

  it('渲染层不得绕过 text-[Npx] 写死字号', () => {
    const offending = new Set<string>();
    for (const { rel, source } of sources) {
      if (FIXED_FONT_SIZE.some((pattern) => pattern.test(source))) offending.add(rel);
    }
    expect([...offending].filter((rel) => !(rel in FIXED_FONT_SIZE_ALLOWLIST))).toEqual([]);
    const stale = Object.keys(FIXED_FONT_SIZE_ALLOWLIST).filter((rel) => !offending.has(rel));
    expect(stale, '白名单里的文件已不再写死字号，请移除').toEqual([]);
  });

  it('SVG <text> 按 viewBox 坐标排版，字号用 fontSize 属性，不得跟随界面字号', () => {
    const offending = sources
      .filter(({ source }) => /<text\b[^>]*?className="[^"]*\btext-\[[\d.]+px\]/.test(source))
      .map(({ rel }) => rel);
    expect(offending).toEqual([]);
  });
});
