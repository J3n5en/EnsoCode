import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  inlinePastedTextMessages,
  loadPastedText,
  pastedTextContextExtension,
} from './pastedTextContext';

const owner = '45451c80-50eb-464e-bd55-366c66d49bff';
const note = '[not inlined: file missing or unreadable]';

type Wire = { role: string; content: unknown };

function textOf(message: Wire | undefined): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block || typeof block !== 'object' || !('text' in block)) return '';
      const text = (block as { text?: unknown }).text;
      return typeof text === 'string' ? text : '';
    })
    .join('');
}

describe('pastedTextContext', () => {
  let root = '';
  let sessionDir = '';

  function writePaste(hex: string, body: string, dir = sessionDir): string {
    const file = path.join(dir, 'pasted-text', owner, hex, 'pasted-text.txt');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
    return file;
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'enso-paste-unit-')));
    sessionDir = path.join(root, 'Application "Support"');
    mkdirSync(sessionDir);
  });

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('把正文附在用户消息副本上，不改原对象、助手消息和图片块', () => {
    const file = writePaste('d76184b6', 'SECRET_PASTE_BODY\n第二行');
    const original = `请总结 @${file}`;
    const textBlock = { type: 'text', text: original };
    const image = { type: 'image', data: 'img' };
    const user: Wire = { role: 'user', content: [textBlock, image] };
    const stringUser: Wire = { role: 'user', content: `补充 @${file}` };
    const assistant: Wire = {
      role: 'assistant',
      content: [{ type: 'text', text: `回声 @${file}` }],
    };
    const messages = [user, assistant, stringUser];
    const block = `<pasted-text path="${file.replaceAll('"', '&quot;')}">\nThe user's pasted text:\nSECRET_PASTE_BODY\n第二行\n</pasted-text>`;

    const sent = inlinePastedTextMessages(messages, (refPath) =>
      loadPastedText(refPath, sessionDir)
    );

    expect(textBlock.text).toBe(original);
    expect(stringUser.content).toBe(`补充 @${file}`);
    expect(sent[1]).toBe(assistant);
    expect(sent[0]).not.toBe(user);
    expect(textOf(sent[0])).toBe(`${original}\n\n${block}`);
    expect(Array.isArray(sent[0]?.content) ? sent[0].content[1] : undefined).toBe(image);
    expect(sent[2]?.content).toBe(`补充 @${file}\n\n${block}`);
  });

  it('不是粘贴引用时原样返回，加载函数即使会吐出秘密也不被用上', () => {
    const messages: Wire[] = [{ role: 'user', content: '看 @/etc/passwd' }];
    const sent = inlinePastedTextMessages(messages, () => ({ ok: true, text: 'ETC_SECRET' }));
    expect(sent).toBe(messages);
    expect(sent[0]?.content).toBe('看 @/etc/passwd');
  });

  it('刚好 100000 字符不截断，多一个字符只留头部并带标记', () => {
    const file = path.join(sessionDir, 'pasted-text', owner, '11111111', 'pasted-text.txt');
    const full = 'B'.repeat(100_000);
    const over = `${'A'.repeat(100_000)}TAIL`;
    const load = (refPath: string) => ({
      ok: true as const,
      text: refPath.endsWith('11111111/pasted-text.txt') ? over : full,
    });
    const exact = path.join(sessionDir, 'pasted-text', owner, '22222222', 'pasted-text.txt');

    const overText = textOf(
      inlinePastedTextMessages([{ role: 'user', content: `请看 @${file}` }], load)[0]
    );
    const exactText = textOf(
      inlinePastedTextMessages([{ role: 'user', content: `请看 @${exact}` }], load)[0]
    );

    expect(overText).toContain(`The user's pasted text:\n${'A'.repeat(100_000)}`);
    expect(overText).not.toContain('TAIL');
    expect(overText).toContain('[truncated: showing first 100000 of 100004 chars]');
    expect(exactText).toContain(full);
    expect(exactText).not.toContain('[truncated:');
  });

  it('只读会话根目录里的 pasted-text.txt，目录外和打不开的文件不返回正文', () => {
    const inside = writePaste('d76184b6', 'INSIDE_BODY');
    mkdirSync(path.join(sessionDir, 'foo'));
    const viaDot = `${sessionDir}/foo/../pasted-text/${owner}/d76184b6/pasted-text.txt`;
    const outside = writePaste('aabbccdd', 'OUTSIDE_SECRET', path.join(root, 'evil'));
    const linkTarget = path.join(root, 'link-target.txt');
    writeFileSync(linkTarget, 'LINK_SECRET');
    const link = path.join(sessionDir, 'pasted-text', owner, 'bbbbbbbb', 'pasted-text.txt');
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(linkTarget, link);
    const dotdot = `${sessionDir}/pasted-text/../../evil/pasted-text/${owner}/aabbccdd/pasted-text.txt`;
    const prefixed = writePaste('cccccccc', 'PREFIX_SECRET', `${sessionDir}-evil`);
    const missing = path.join(sessionDir, 'pasted-text', owner, 'dddddddd', 'pasted-text.txt');
    const unreadable = writePaste('eeeeeeee', 'UNREADABLE_SECRET');
    chmodSync(unreadable, 0);
    const other = path.join(sessionDir, 'pasted-text', owner, 'ffffffff', 'notes.txt');
    mkdirSync(path.dirname(other), { recursive: true });
    writeFileSync(other, 'OTHER_SECRET');

    expect(loadPastedText(inside, sessionDir)).toEqual({ ok: true, text: 'INSIDE_BODY' });
    expect(loadPastedText(viaDot, sessionDir)).toEqual({ ok: true, text: 'INSIDE_BODY' });
    for (const file of [outside, link, dotdot, prefixed, missing, unreadable, other]) {
      const loaded = loadPastedText(file, sessionDir);
      expect(loaded).toEqual({ ok: false, note });
      expect(JSON.stringify(loaded)).not.toMatch(/SECRET/);
    }
    expect(loadPastedText(outside, path.join(root, 'missing-root'))).toEqual({
      ok: false,
      note,
    });
  });

  it('每次模型调用都看当前 active tools，有 read 时不改消息', () => {
    const file = writePaste('d76184b6', 'SECRET_PASTE_BODY');
    const messages: Wire[] = [{ role: 'user', content: `请总结 @${file}` }];
    let tools = ['read'];
    const extension = pastedTextContextExtension(sessionDir);
    let handler: ((event: { messages: Wire[] }) => { messages?: Wire[] } | undefined) | undefined;
    extension.factory({
      on(event: string, next: (payload: { messages: Wire[] }) => unknown) {
        if (event === 'context') handler = next as NonNullable<typeof handler>;
      },
      getActiveTools: () => tools,
    } as never);
    if (!handler) throw new Error('pasted-text-context did not register a context handler');

    expect(handler({ messages })).toBeUndefined();
    tools = ['bash'];
    const sent = handler({ messages });
    expect(textOf(sent?.messages?.[0])).toContain('SECRET_PASTE_BODY');
    expect(textOf(sent?.messages?.[0])).toContain(`@${file}`);
    expect(messages[0]?.content).toBe(`请总结 @${file}`);
    tools = ['read'];
    expect(handler({ messages })).toBeUndefined();
  });
});
