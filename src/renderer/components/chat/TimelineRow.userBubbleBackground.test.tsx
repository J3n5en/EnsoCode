import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planFeedbackText } from '@shared/planMode';
import { buildWorkflowPresetMessage } from '@shared/workflowPresetMessage';
import { parseHTML } from 'linkedom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compile } from 'tailwindcss';
import { describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({}),
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select?: (state: object) => unknown) =>
    select ? select({ conversations: {} }) : null,
}));
vi.mock('./Markdown', () => ({
  Markdown: () => null,
  LocalFileTrigger: ({ children }: { children: unknown }) => children,
}));

const GLOBALS = fileURLToPath(new URL('../../styles/globals.css', import.meta.url));

type Block = { selector: string; body: string; layers: string[] };

function blocks(css: string): Block[] {
  const out: Block[] = [];
  const stack: string[] = [];
  let buf = '';
  for (const ch of css.replace(/@[a-z-]+[^{};]*;/g, '')) {
    if (ch === '{') {
      stack.push(buf.trim());
      buf = '';
    } else if (ch === '}') {
      const head = stack.pop() ?? '';
      if (!head.startsWith('@')) {
        out.push({
          selector: head,
          body: buf,
          layers: stack.filter((s) => s.startsWith('@layer')),
        });
      }
      buf = '';
    } else {
      buf += ch;
    }
  }
  return out;
}

async function compileGlobals(candidates: string[]) {
  const source = readFileSync(GLOBALS, 'utf8').replace(/@import "\.\/shared\.css";/, '');
  const compiler = await compile(source, {
    base: GLOBALS,
    loadStylesheet: async (id, base) => {
      if (id === 'tailwindcss') {
        const path = fileURLToPath(import.meta.resolve('tailwindcss/index.css'));
        return { path, base: path, content: readFileSync(path, 'utf8') };
      }
      if (id.startsWith('./ui-styles/')) {
        const path = resolve(dirname(base), id);
        return { path, base: path, content: readFileSync(path, 'utf8') };
      }
      throw new Error(`unexpected import ${id}`);
    },
  });
  return blocks(compiler.build(candidates));
}

const renderUserRow = (text: string) => {
  const item: TimelineItem = { kind: 'user', key: 'u', text, images: [] };
  const markup = renderToStaticMarkup(createElement(TimelineRow, { item }));
  return parseHTML(`<html><body>${markup}</body></html>`).document;
};

const skillBlock = (name: string) =>
  `<skill name="${name}" location="/skills/${name}/SKILL.md">\nReferences are relative to /skills/${name}.\n\n# ${name}\n</skill>`;

describe('背景图模式下用户消息气泡透明度', () => {
  it('globals.css 在 html.bg-image-enabled 下为 user-bubble 提供未分层半透明底色，覆盖 bg-muted', async () => {
    const all = await compileGlobals(['bg-muted']);
    const rule = all.find(
      (b) =>
        b.selector.includes('html.bg-image-enabled') &&
        /\[data-slot=['"]user-bubble['"]\]/.test(b.selector)
    );
    expect(rule, 'html.bg-image-enabled user-bubble rule').toBeDefined();
    expect(rule?.layers).toEqual([]);
    expect(rule?.body).toMatch(
      /background-color:\s*oklch\(from var\(--muted\) l c h \/ var\(--bg-composer-alpha,\s*0\.6\)\)/
    );
    const mutedUtility = all.find((b) => b.selector === '.bg-muted');
    expect(mutedUtility?.layers.join(' ')).toContain('utilities');
  });

  it('各类已发送用户消息气泡都标记 data-slot="user-bubble"', () => {
    const cases: Array<[string, string]> = [
      ['普通纯文本', '修一下用户消息气泡背景'],
      ['展开后的技能块', `${skillBlock('poteto-mode')}\n\n先了解一下所有的 ui`],
      ['未展开的 /skill: 命令', '/skill:poteto-mode 修一下这个'],
      ['多个未展开 /skill: 命令', '/skill:poteto-mode /skill:unslop 一起检查'],
      ['普通斜杠命令', '/compact 压缩上下文'],
      [
        '预设工作流',
        buildWorkflowPresetMessage({
          id: 'parallel-review',
          name: 'Parallel review',
          args: { target: 'working tree' },
        }),
      ],
      ['计划修改意见', planFeedbackText('plan-1', '收窄改动范围')],
      ['旧格式文件引用', '看看这个文件\n\n@src/index.ts'],
      ['带注入段落的正文', '<goal-continuation>\n继续收尾\n</goal-continuation>\n\n顺手修气泡'],
    ];

    for (const [label, text] of cases) {
      const doc = renderUserRow(text);
      const bubble = doc.querySelector('[data-slot="user-bubble"]');
      expect(bubble, `${label} should render data-slot="user-bubble"`).not.toBeNull();
    }
  });

  it('来自主 agent 的左侧蓝色气泡不套用 user-bubble', () => {
    const doc = renderUserRow('<message-from-main-agent>\n执行任务\n</message-from-main-agent>');
    expect(doc.querySelector('[data-slot="user-bubble"]')).toBeNull();
  });
});
