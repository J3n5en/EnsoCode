import { parseHTML } from 'linkedom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

const BLOCK_TAGS = new Set(['DIV', 'P', 'PRE', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'SECTION']);

const skillBlock = (name: string) =>
  `<skill name="${name}" location="/skills/${name}/SKILL.md">\nReferences are relative to /skills/${name}.\n\n# ${name}\n</skill>`;

const render = (text: string) => {
  const item: TimelineItem = { kind: 'user', key: 'u', text, images: [] };
  const markup = renderToStaticMarkup(createElement(TimelineRow, { item }));
  return parseHTML(`<html><body>${markup}</body></html>`).document;
};

/** 文本恰为 label 的最深元素（技能胶囊） */
const chipOf = (doc: Document, label: string): Element => {
  const found = [...doc.querySelectorAll('*')].filter((el) => el.textContent?.trim() === label);
  const chip = found.at(-1);
  if (!chip) throw new Error(`chip ${label} not rendered`);
  return chip;
};

/** 包含 snippet 的最深元素（正文所在节点） */
const textOf = (doc: Document, snippet: string): Element => {
  const found = [...doc.querySelectorAll('*')].filter((el) => el.textContent?.includes(snippet));
  const deepest = found.at(-1);
  if (!deepest) throw new Error(`text ${snippet} not rendered`);
  return deepest;
};

const ancestors = (el: Element): Element[] => {
  const out: Element[] = [];
  for (let node: Element | null = el; node; node = node.parentElement) out.push(node);
  return out;
};

/** a 与 b 在同一行内排版：两者到最近公共祖先之间都没有块级元素 */
const flowsInline = (a: Element, b: Element): boolean => {
  const upA = ancestors(a);
  const upB = ancestors(b);
  const common = upA.find((el) => upB.includes(el));
  if (!common) return false;
  const between = (up: Element[]) => up.slice(0, up.indexOf(common));
  return [...between(upA), ...between(upB)].every((el) => !BLOCK_TAGS.has(el.tagName));
};

describe('已发送消息里的技能胶囊与正文内联排版', () => {
  it('展开后的技能块：胶囊后紧跟正文，同一行内排版', () => {
    const doc = render(`${skillBlock('poteto-mode')}\n\n是不是应该写这些流程的脚本作为 tool?`);
    expect(flowsInline(chipOf(doc, 'poteto-mode'), textOf(doc, '是不是应该写这些流程的脚本'))).toBe(
      true
    );
  });

  it('多个技能块：每个胶囊都与正文同行内排版', () => {
    const doc = render(`${skillBlock('a-skill')}\n\n${skillBlock('b-skill')}\n\n做事`);
    const body = textOf(doc, '做事');
    expect(flowsInline(chipOf(doc, 'a-skill'), body)).toBe(true);
    expect(flowsInline(chipOf(doc, 'b-skill'), body)).toBe(true);
  });

  it('未展开的 /skill: 命令（单个与多个）同样内联', () => {
    const single = render('/skill:poteto-mode 修一下这个');
    expect(flowsInline(chipOf(single, 'poteto-mode'), textOf(single, '修一下这个'))).toBe(true);
    const multi = render('/skill:a-skill /skill:b-skill 修一下那个');
    expect(flowsInline(chipOf(multi, 'b-skill'), textOf(multi, '修一下那个'))).toBe(true);
  });

  it('多段正文：首段与胶囊同行，后续段落原样保留换行', () => {
    const doc = render(
      `${skillBlock('poteto-mode')}\n\n第一段\n\n- 列表项\n\n\`\`\`\ncode\n\`\`\``
    );
    const body = textOf(doc, '第一段');
    expect(flowsInline(chipOf(doc, 'poteto-mode'), body)).toBe(true);
    expect(body.textContent).toContain('第一段\n\n- 列表项\n\n```\ncode\n```');
  });

  it('只有技能没有正文时，气泡里只有胶囊', () => {
    const doc = render(skillBlock('poteto-mode'));
    const bubble = doc.querySelector('[data-enso="message-user"]');
    expect(bubble?.textContent?.trim()).toBe('poteto-mode');
  });
});

const chatRef = (title: string, file: string) =>
  `[Referenced past chat "${title}" — transcript file: ${file} (pi session jsonl; read it if relevant)]`;

/** 技能正文不外露：气泡里看不到 SKILL.md 内容和字面 </skill> */
const expectNoSkillLeak = (doc: Document) => {
  const text = doc.querySelector('[data-enso="message-user"]')?.textContent ?? '';
  expect(text).not.toContain('</skill>');
  expect(text).not.toContain('<skill');
  expect(text).not.toContain('References are relative to');
  expect(text).not.toContain('Referenced past chat');
};

describe('技能与引用同时使用时，技能仍折叠成胶囊', () => {
  const history = chatRef('只读：排查 fseventsd 11G', '/s/fseventsd.jsonl');

  it('技能 + 独占一段的历史会话引用：技能胶囊与会话胶囊都在，正文不外露', () => {
    const doc = render(`${skillBlock('poteto-mode')}\n\n${history}`);
    expectNoSkillLeak(doc);
    chipOf(doc, 'poteto-mode');
    chipOf(doc, '只读：排查 fseventsd 11G');
  });

  it('技能 + 正文 + 历史会话引用：正文照常显示', () => {
    const doc = render(`${skillBlock('poteto-mode')}\n\n修一下这个\n\n${history}`);
    expectNoSkillLeak(doc);
    chipOf(doc, 'poteto-mode');
    chipOf(doc, '只读：排查 fseventsd 11G');
    expect(flowsInline(chipOf(doc, 'poteto-mode'), textOf(doc, '修一下这个'))).toBe(true);
  });

  it('多个技能 + 文件引用 + 历史会话引用', () => {
    const doc = render(
      `${skillBlock('a-skill')}\n\n${skillBlock('b-skill')}\n\n@src/main.ts\n${history}`
    );
    expectNoSkillLeak(doc);
    chipOf(doc, 'a-skill');
    chipOf(doc, 'b-skill');
    chipOf(doc, 'main.ts');
    chipOf(doc, '只读：排查 fseventsd 11G');
  });

  it('技能 + 独占一段的文件引用', () => {
    const doc = render(`${skillBlock('poteto-mode')}\n\n@src/main.ts`);
    expectNoSkillLeak(doc);
    chipOf(doc, 'poteto-mode');
    chipOf(doc, 'main.ts');
  });

  it('未展开的多个 /skill: + 历史会话引用：每个技能都是胶囊', () => {
    const doc = render(`/skill:a-skill /skill:b-skill 做事\n\n${history}`);
    expectNoSkillLeak(doc);
    chipOf(doc, 'a-skill');
    chipOf(doc, 'b-skill');
    chipOf(doc, '只读：排查 fseventsd 11G');
  });
});
