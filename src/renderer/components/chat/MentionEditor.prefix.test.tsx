import type { AgentTypeMentionCandidate } from '@shared/types/mentions';
import { parseHTML } from 'linkedom';
import { act, useEffect, useRef } from 'react';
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
});
