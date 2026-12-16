// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPOSER_DROP_ID, projectDragPayload, routeDrop } from './dragDrop';
import { MentionEditor, type MentionEditorHandle } from './MentionEditor';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let root: Root;
let host: HTMLElement;
let editor: MentionEditorHandle | null = null;

function Harness() {
  return (
    <MentionEditor
      ref={(handle) => {
        editor = handle;
      }}
      slashes={[]}
      placeholder="placeholder"
      onStateChange={() => {}}
      onKeyDown={() => {}}
      onPaste={() => {}}
      onCompositionStart={() => {}}
      onCompositionEnd={() => {}}
    />
  );
}

const textbox = () => host.querySelector('[role="textbox"]') as HTMLElement;
const fileChip = () => textbox().querySelector<HTMLElement>('[data-mention-kind="file"]');

/** 把光标放到正文末尾，模拟用户在输入框里拖入项目前的落点 */
function caretAtEnd(node: Text) {
  const selection = document.getSelection();
  if (!selection) throw new Error('jsdom 应当提供 Selection');
  const range = document.createRange();
  range.setStart(node, node.length);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

async function insertChip(path: string, label?: string): Promise<HTMLElement> {
  await act(async () => root.render(<Harness />));
  await act(async () => editor?.setSegments([{ type: 'text', text: '看看 ' }]));
  caretAtEnd(textbox().firstChild as Text);
  await act(async () => editor?.insertFileChip(path, label));
  const chip = fileChip();
  if (!chip) throw new Error('应插入文件 chip');
  return chip;
}

/** 侧栏项目拖入输入框的真实链路：routeDrop → insertComposerMention → insertMention */
async function insertProjectMention(alias?: string): Promise<HTMLElement> {
  const path = '/repo/checkout-service';
  const action = routeDrop(
    projectDragPayload({ id: 'p1', name: 'checkout-service', path, ...(alias ? { alias } : {}) }),
    COMPOSER_DROP_ID,
    undefined
  );
  if (action?.kind !== 'insert-file-mention') throw new Error('项目拖入应产出 insert-file-mention');
  await act(async () => root.render(<Harness />));
  await act(async () => editor?.setSegments([{ type: 'text', text: '看看 ' }]));
  caretAtEnd(textbox().firstChild as Text);
  await act(async () =>
    editor?.insertMention({
      kind: 'file',
      id: action.path,
      label: action.label,
      relativePath: action.path,
    })
  );
  const chip = fileChip();
  if (!chip) throw new Error('应插入文件 chip');
  return chip;
}

beforeEach(() => {
  editor = null;
  host = document.createElement('div');
  document.body.appendChild(host);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.getSelection()?.removeAllRanges();
});

describe('MentionEditor 文件 chip 文案', () => {
  const longAlias = '结算服务线上主仓-生产环境-东京节点-🚀-very-long-alias-name-checkout';

  it('带别名 → 文案是别名全文，悬停提示同时给出别名与路径', async () => {
    const chip = await insertChip('/repo/checkout-service', longAlias);
    const text = chip.querySelector<HTMLElement>('.truncate');

    expect(text?.textContent).toBe(longAlias);
    expect(chip.title).toContain(longAlias);
    expect(chip.title).toContain('/repo/checkout-service');
    expect(chip.className).toContain('max-w-52');
  });

  it('不带别名 → 文案回落目录名，悬停提示只有路径', async () => {
    const chip = await insertChip('/repo/checkout-service');

    expect(chip.querySelector('.truncate')?.textContent).toBe('checkout-service');
    expect(chip.title).toBe('/repo/checkout-service');
    expect(chip.title).not.toContain(' · ');
  });

  it('别名与目录名相同 → 只显示一次，悬停提示不重复', async () => {
    const chip = await insertChip('/repo/checkout-service', 'checkout-service');
    const text = chip.querySelector<HTMLElement>('.truncate');

    expect(text?.textContent).toBe('checkout-service');
    expect(chip.title).toBe('/repo/checkout-service');
    expect(chip.title).not.toContain(' · ');
  });

  it('侧栏拖入带别名的项目 → 卡片文案是别名，悬停提示含别名与路径', async () => {
    const chip = await insertProjectMention('结算服务');

    expect(chip.querySelector('.truncate')?.textContent).toBe('结算服务');
    expect(chip.title).toBe('结算服务 · /repo/checkout-service');
  });
});
