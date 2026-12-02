import type { AgentTypeMentionCandidate } from '@shared/types/mentions';
import { parseHTML } from 'linkedom';
import { act, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MentionEditor, type MentionEditorHandle } from './MentionEditor';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let root: Root;
let host: HTMLElement;
let editor: MentionEditorHandle | null = null;

function Harness({
  slashes = [],
  recipient,
  placeholder = 'placeholder',
  onRemoveSlash,
  onRemoveRecipient,
}: {
  slashes?: readonly string[];
  recipient?: AgentTypeMentionCandidate;
  placeholder?: string;
  onRemoveSlash?: (name: string) => void;
  onRemoveRecipient?: () => void;
}) {
  const ref = useRef<MentionEditorHandle>(null);
  useEffect(() => {
    editor = ref.current;
  }, []);
  return (
    <MentionEditor
      ref={ref}
      slashes={slashes}
      recipient={recipient}
      placeholder={placeholder}
      onRemoveSlash={onRemoveSlash}
      onRemoveRecipient={onRemoveRecipient}
      onStateChange={() => {}}
      onKeyDown={() => {}}
      onPaste={() => {}}
      onCompositionStart={() => {}}
      onCompositionEnd={() => {}}
    />
  );
}

const textbox = () => host.querySelector('[role="textbox"]') as HTMLElement;

/** 像 Composer 一样自己持有前置胶囊状态，用来核对「看到的胶囊」与「会发送的胶囊」 */
let sentPrefix: { slashes: readonly string[]; recipient?: string } = { slashes: [] };

function StatefulHarness({
  initialSlashes,
  initialRecipient,
}: {
  initialSlashes: string[];
  initialRecipient?: AgentTypeMentionCandidate;
}) {
  const ref = useRef<MentionEditorHandle>(null);
  const [slashes, setSlashes] = useState<string[]>(initialSlashes);
  const [recipient, setRecipient] = useState(initialRecipient);
  sentPrefix = { slashes, recipient: recipient?.typeKey };
  useEffect(() => {
    editor = ref.current;
  }, []);
  return (
    <MentionEditor
      ref={ref}
      slashes={slashes}
      recipient={recipient}
      placeholder="placeholder"
      onRemoveSlash={(name) => setSlashes((current) => current.filter((item) => item !== name))}
      onRemoveRecipient={() => setRecipient(undefined)}
      onPrefixChange={(prefix) => {
        setSlashes([...prefix.slashes]);
        setRecipient(prefix.recipient);
      }}
      onStateChange={() => {}}
      onKeyDown={() => {}}
      onPaste={() => {}}
      onCompositionStart={() => {}}
      onCompositionEnd={() => {}}
    />
  );
}

const visiblePrefix = () => ({
  slashes: [...textbox().querySelectorAll('[data-slash]')].map((chip) =>
    chip.getAttribute('data-slash')
  ),
  recipient: textbox()
    .querySelector('[data-prefix-kind="recipient"]')
    ?.getAttribute('data-recipient-key'),
});

beforeEach(() => {
  editor = null;
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(dom.window, { getSelection: () => null });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Text', dom.window.Text);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('MentionEditor 前置胶囊内联', () => {
  const agent: AgentTypeMentionCandidate = {
    kind: 'agent-type',
    id: 'builtin:code',
    typeKey: 'builtin:code',
    label: 'Code',
    displayName: 'Code',
    description: '',
    source: 'builtin',
    locked: false,
    canDisable: true,
    canEdit: false,
  };

  it('将 recipient 与 slashes 作为编辑器首部内联原子块渲染，不污染正文段模型', async () => {
    await act(async () =>
      root.render(<Harness recipient={agent} slashes={['/skill:poteto-mode', '/skill:swarm']} />)
    );
    await act(async () => {
      editor?.setSegments([{ type: 'text', text: '先修复已知问题' }]);
    });

    const prefixChips = [...textbox().querySelectorAll('[data-prefix-kind]')];
    expect(prefixChips).toHaveLength(3);
    expect(prefixChips[0]?.getAttribute('data-prefix-kind')).toBe('recipient');
    expect(prefixChips[1]?.getAttribute('data-slash')).toBe('/skill:poteto-mode');
    expect(prefixChips[2]?.getAttribute('data-slash')).toBe('/skill:swarm');
    expect(prefixChips.every((chip) => chip.getAttribute('contenteditable') === 'false')).toBe(
      true
    );
    expect(editor?.getSegments()).toEqual([{ type: 'text', text: '先修复已知问题' }]);
    expect(textbox().dataset.empty).toBe('false');
  });

  it('点击前置胶囊删除按钮回调对应删除，空正文时保持 data-empty 占位态', async () => {
    const onRemoveSlash = vi.fn();
    const onRemoveRecipient = vi.fn();
    await act(async () =>
      root.render(
        <Harness
          recipient={agent}
          slashes={['/skill:poteto-mode']}
          onRemoveSlash={onRemoveSlash}
          onRemoveRecipient={onRemoveRecipient}
        />
      )
    );

    expect(textbox().dataset.empty).toBe('true');

    const slashRemove = textbox().querySelector(
      '[data-slash="/skill:poteto-mode"] [data-prefix-remove]'
    ) as HTMLElement;
    await act(async () => {
      slashRemove.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    expect(onRemoveSlash).toHaveBeenCalledWith('/skill:poteto-mode');

    const recipientRemove = textbox().querySelector(
      '[data-prefix-kind="recipient"] [data-prefix-remove]'
    ) as HTMLElement;
    await act(async () => {
      recipientRemove.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    expect(onRemoveRecipient).toHaveBeenCalledTimes(1);
  });

  it('全选删除后撤销恢复的胶囊会回到发送状态，看到的胶囊就是会发送的胶囊', async () => {
    await act(async () =>
      root.render(<StatefulHarness initialRecipient={agent} initialSlashes={['/skill:alpha']} />)
    );
    await act(async () => {
      editor?.setSegments([{ type: 'text', text: 'body' }]);
    });
    const input = () => textbox().dispatchEvent(new window.Event('input', { bubbles: true }));

    // 浏览器原生全选删除：胶囊与正文一起从 DOM 移除
    const removed = [...textbox().childNodes];
    await act(async () => {
      for (const node of removed) node.remove();
      input();
    });
    expect(sentPrefix).toEqual({ slashes: [], recipient: undefined });
    expect(visiblePrefix()).toEqual({ slashes: [], recipient: undefined });

    // 原生撤销把同一批节点放回原位
    await act(async () => {
      textbox().append(...removed);
      input();
    });
    expect(visiblePrefix()).toEqual({ slashes: ['/skill:alpha'], recipient: 'builtin:code' });
    expect(sentPrefix).toEqual({ slashes: ['/skill:alpha'], recipient: 'builtin:code' });
    expect(editor?.getSegments()).toEqual([{ type: 'text', text: 'body' }]);
  });
});
