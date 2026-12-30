// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { compile } from 'tailwindcss';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * 校验 globals.css 经 Tailwind v4 编译后的真实 user-select 级联结果：
 * - 全局默认禁用选择，.select-text 区域放开，按钮/[role=button] 在桌面与触屏均保持不可选
 * - 可拖选的行内路径 CopyableCode（[data-copy-code]）不被 [role=button] 规则误杀
 * - 显式 .select-none 子树（命令面板选项、裁剪/画布、复选框标签、消息元数据）不被 .select-text * 穿透
 * - 按钮或 .select-none 容器内嵌套的 input/textarea/contenteditable 仍保持可选可编辑
 */
const GLOBALS = resolve(process.cwd(), 'src/renderer/styles/globals.css');
const require = createRequire(resolve(process.cwd(), 'package.json'));

type Layer = 'theme' | 'base' | 'components' | 'utilities' | null;
type Specificity = readonly [number, number, number];
type Rule = {
  selector: string;
  value: string;
  layer: Layer;
  media: string[];
  specificity: Specificity;
  order: number;
};

const LAYER_PRIORITY: Record<Exclude<Layer, null>, number> = {
  theme: 1,
  base: 2,
  components: 3,
  utilities: 4,
};

/** 按顶层逗号拆开选择器列表，忽略 :is(...) / :not(...) / [...] 内的逗号 */
function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < list.length; i += 1) {
    const ch = list[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen -= 1;
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket -= 1;
    else if (ch === ',' && depthParen === 0 && depthBracket === 0) {
      const part = list.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = list.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function compareSpec(a: Specificity, b: Specificity): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function maxSpec(items: Specificity[]): Specificity {
  return items.reduce<Specificity>(
    (best, cur) => (compareSpec(cur, best) > 0 ? cur : best),
    [0, 0, 0]
  );
}

/** 计算单条 CSS 选择器权重 (id, class/attr/pseudo-class, type/pseudo-element) */
function specificityOf(selector: string): Specificity {
  let a = 0;
  let b = 0;
  let c = 0;
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i];
    if (/\s|>|\+|~|\*/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '#') {
      a += 1;
      i += 1;
      while (i < selector.length && /[A-Za-z0-9_-]/.test(selector[i])) i += 1;
      continue;
    }
    if (ch === '.') {
      b += 1;
      i += 1;
      while (i < selector.length && /[A-Za-z0-9_\\:-]/.test(selector[i])) i += 1;
      continue;
    }
    if (ch === '[') {
      b += 1;
      i += 1;
      let quote: string | null = null;
      while (i < selector.length) {
        const cur = selector[i];
        if (quote) {
          if (cur === '\\') i += 1;
          else if (cur === quote) quote = null;
        } else if (cur === '"' || cur === "'") {
          quote = cur;
        } else if (cur === ']') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === ':') {
      const isPseudoElement = selector[i + 1] === ':';
      i += isPseudoElement ? 2 : 1;
      const nameStart = i;
      while (i < selector.length && /[A-Za-z0-9_-]/.test(selector[i])) i += 1;
      const name = selector.slice(nameStart, i);
      if (selector[i] === '(') {
        let depth = 1;
        const argStart = i + 1;
        i += 1;
        while (i < selector.length && depth > 0) {
          if (selector[i] === '(') depth += 1;
          else if (selector[i] === ')') depth -= 1;
          i += 1;
        }
        const arg = selector.slice(argStart, i - 1);
        if (name === 'where') continue;
        if (name === 'is' || name === 'not' || name === 'has') {
          const best = maxSpec(splitSelectors(arg).map(specificityOf));
          a += best[0];
          b += best[1];
          c += best[2];
          continue;
        }
      }
      if (isPseudoElement) c += 1;
      else b += 1;
      continue;
    }
    if (/[A-Za-z_-]/.test(ch)) {
      c += 1;
      while (i < selector.length && /[A-Za-z0-9_-]/.test(selector[i])) i += 1;
      continue;
    }
    i += 1;
  }
  return [a, b, c];
}

function parseUserSelectRules(css: string): Rule[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@[a-z-]+[^{};]*;/g, '');
  const rules: Rule[] = [];
  const stack: string[] = [];
  let buf = '';
  let order = 0;
  for (const ch of stripped) {
    if (ch === '{') {
      stack.push(buf.trim());
      buf = '';
    } else if (ch === '}') {
      const head = stack.pop() ?? '';
      if (!head.startsWith('@')) {
        const match = /(?:^|[\s;])user-select\s*:\s*([^;]+)/.exec(buf);
        if (match) {
          const value = match[1].replace(/!important/, '').trim();
          const layerRaw = stack.findLast((s) => s.startsWith('@layer'));
          const layerName = layerRaw ? layerRaw.replace(/^@layer\s+/, '').trim() : null;
          const layer: Layer =
            layerName === 'theme' ||
            layerName === 'base' ||
            layerName === 'components' ||
            layerName === 'utilities'
              ? layerName
              : null;
          const media = stack.filter((s) => s.startsWith('@media'));
          for (const selector of splitSelectors(head)) {
            if (selector.includes('::')) continue;
            rules.push({
              selector,
              value,
              layer,
              media,
              specificity: specificityOf(selector),
              order: order++,
            });
          }
        }
      }
      buf = '';
    } else {
      buf += ch;
    }
  }
  return rules;
}

function layerRank(layer: Layer): number {
  return layer === null ? 5 : LAYER_PRIORITY[layer];
}

function computedUserSelect(
  element: Element,
  allRules: readonly Rule[],
  pointer: 'fine' | 'coarse' = 'fine'
): string {
  const active = allRules.filter((rule) =>
    rule.media.every((m) =>
      m.includes('pointer: coarse')
        ? pointer === 'coarse'
        : !m.includes('pointer: fine') || pointer === 'fine'
    )
  );
  let node: Element | null = element;
  while (node) {
    let winner: Rule | null = null;
    for (const rule of active) {
      if (!node.matches(rule.selector)) continue;
      if (
        !winner ||
        layerRank(rule.layer) > layerRank(winner.layer) ||
        (layerRank(rule.layer) === layerRank(winner.layer) &&
          (compareSpec(rule.specificity, winner.specificity) > 0 ||
            (compareSpec(rule.specificity, winner.specificity) === 0 && rule.order > winner.order)))
      ) {
        winner = rule;
      }
    }
    if (winner) return winner.value;
    node = node.parentElement;
  }
  return 'auto';
}

function mount(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  document.body.appendChild(root);
  return root;
}

let rules: Rule[] = [];

beforeAll(async () => {
  const source = readFileSync(GLOBALS, 'utf8').replace(/@import "\.\/shared\.css";/, '');
  const compiler = await compile(source, {
    base: GLOBALS,
    loadStylesheet: async (id) => {
      if (id !== 'tailwindcss') throw new Error(`unexpected import ${id}`);
      const path = require.resolve('tailwindcss/index.css');
      return { path, base: path, content: readFileSync(path, 'utf8') };
    },
  });
  rules = parseUserSelectRules(compiler.build(['select-text', 'select-none']));
});

describe('globals.css 文本划选与按钮排除级联', () => {
  it('桌面端默认不可选，.select-text 区域可选，按钮和普通 role=button 不可选', () => {
    const root = mount(`
      <div id="chrome"><span id="chrome-label">Header</span></div>
      <div class="select-text">
        <p id="body"><span id="body-span">Hello</span></p>
        <button id="btn" type="button"><span id="btn-label">Allow</span></button>
        <div id="row" role="button"><span id="row-label">Session</span></div>
      </div>
    `);
    try {
      expect(computedUserSelect(root.querySelector('#chrome-label')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#body')!, rules, 'fine')).toBe('text');
      expect(computedUserSelect(root.querySelector('#body-span')!, rules, 'fine')).toBe('text');
      expect(computedUserSelect(root.querySelector('#btn')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#btn-label')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#row')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#row-label')!, rules, 'fine')).toBe('none');
    } finally {
      root.remove();
    }
  });

  it('Markdown 内的 CopyableCode（data-copy-code）在桌面端仍保持可划选，不因 role=button 被误杀', () => {
    const root = mount(`
      <div class="md-math select-text">
        <p>Edit <span role="button" data-copy-code=""><code id="path">src/new-file.ts</code></span> now.</p>
      </div>
    `);
    try {
      const host = root.querySelector('[data-copy-code]')!;
      const code = root.querySelector('#path')!;
      expect(computedUserSelect(host, rules, 'fine')).toBe('text');
      expect(computedUserSelect(code, rules, 'fine')).toBe('text');
      expect(computedUserSelect(host, rules, 'coarse')).toBe('text');
      expect(computedUserSelect(code, rules, 'coarse')).toBe('text');
    } finally {
      root.remove();
    }
  });

  it('select-text 内的显式 select-none 子树（命令面板选项、复选框标签、Mermaid 画布、消息元数据）整体不可选', () => {
    const root = mount(`
      <div data-slot="command-dialog-popup" class="select-text">
        <div role="option" class="select-none" id="cmd-item">
          <div><span id="cmd-title">Open Settings</span><mark id="cmd-hit">Settings</mark></div>
        </div>
      </div>
      <div data-slot="dialog-popup" class="select-text">
        <label class="select-none" id="chk-label">
          <input id="chk-input" type="checkbox" />
          <span id="chk-text">Hide cost</span>
        </label>
      </div>
      <div class="md-math select-text">
        <div class="select-none" id="mermaid-canvas">
          <svg><text id="mermaid-node">Step A</text></svg>
        </div>
      </div>
      <div class="select-text">
        <div data-quote-skip="" class="select-none">
          <span id="meta-time">19:20</span>
        </div>
      </div>
    `);
    try {
      expect(computedUserSelect(root.querySelector('#cmd-item')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#cmd-title')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#cmd-hit')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#chk-label')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#chk-text')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#chk-input')!, rules, 'fine')).toBe('text');
      expect(computedUserSelect(root.querySelector('#mermaid-node')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#meta-time')!, rules, 'fine')).toBe('none');
    } finally {
      root.remove();
    }
  });

  it('嵌套在 role=button 或 select-none 内的 input / textarea / contenteditable 仍保持可选可编辑', () => {
    const root = mount(`
      <div data-slot="sheet-popup" class="select-text">
        <div role="button">
          <input id="rename-input" type="text" value="Session 1" />
          <textarea id="rename-area">notes</textarea>
          <div id="rename-ce" contenteditable="true">
            <span id="rename-ce-span">rich</span>
            <span id="rename-ce-chip" class="select-none"><span id="rename-ce-chip-text">@a</span></span>
          </div>
        </div>
        <div class="select-none">
          <input id="filter-input" type="text" value="q" />
        </div>
      </div>
    `);
    try {
      expect(computedUserSelect(root.querySelector('#rename-input')!, rules, 'fine')).toBe('text');
      expect(computedUserSelect(root.querySelector('#rename-area')!, rules, 'fine')).toBe('text');
      expect(computedUserSelect(root.querySelector('#rename-ce')!, rules, 'fine')).toBe('text');
      expect(computedUserSelect(root.querySelector('#rename-ce-span')!, rules, 'fine')).toBe(
        'text'
      );
      expect(computedUserSelect(root.querySelector('#rename-ce-chip')!, rules, 'fine')).toBe(
        'none'
      );
      expect(computedUserSelect(root.querySelector('#rename-ce-chip-text')!, rules, 'fine')).toBe(
        'none'
      );
      expect(computedUserSelect(root.querySelector('#filter-input')!, rules, 'fine')).toBe('text');
    } finally {
      root.remove();
    }
  });

  it('diffs-container 与独立的 contenteditable（含 select-none 胶囊）不受误伤', () => {
    const root = mount(`
      <diffs-container id="standalone-diff"></diffs-container>
      <div class="select-text">
        <diffs-container id="timeline-diff"></diffs-container>
      </div>
      <div id="mention-editor" contenteditable="true">
        <span id="chip" class="select-none"><span id="chip-text">@file</span></span>
      </div>
    `);
    try {
      expect(computedUserSelect(root.querySelector('#standalone-diff')!, rules, 'fine')).toBe(
        'text'
      );
      expect(computedUserSelect(root.querySelector('#timeline-diff')!, rules, 'fine')).toBe('text');
      expect(computedUserSelect(root.querySelector('#mention-editor')!, rules, 'fine')).toBe(
        'text'
      );
      expect(computedUserSelect(root.querySelector('#chip')!, rules, 'fine')).toBe('none');
      expect(computedUserSelect(root.querySelector('#chip-text')!, rules, 'fine')).toBe('none');
    } finally {
      root.remove();
    }
  });
});
