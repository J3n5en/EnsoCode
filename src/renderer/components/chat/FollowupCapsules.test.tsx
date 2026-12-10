import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FollowupCapsules, type FollowupCapsulesProps } from './FollowupCapsules';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

let root: Root;

async function renderCapsules(props: FollowupCapsulesProps) {
  await act(async () => {
    root.render(<FollowupCapsules {...props} />);
  });
}

function capsuleButtons(): HTMLButtonElement[] {
  return Array.from(
    document.querySelectorAll('[data-slot="followup-capsule"]')
  ) as unknown as HTMLButtonElement[];
}

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.getElementById('root') as unknown as HTMLElement);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('FollowupCapsules', () => {
  it('归一化并渲染最多 3 条建议；点击仅填入输入框并隐藏胶囊', async () => {
    const onFillInput = vi.fn();
    const onDismiss = vi.fn();

    await renderCapsules({
      conversationId: 'conv-1',
      suggestions: [
        '好的',
        '跑一下单测',
        '跑一下单测！',
        '检查类型错误',
        '查看 git diff',
        '第四条不显示',
      ],
      onFillInput,
      onDismiss,
    });

    const buttons = capsuleButtons();
    expect(buttons.map((b) => b.textContent)).toEqual([
      '跑一下单测',
      '检查类型错误',
      '查看 git diff',
    ]);

    await act(async () => {
      buttons[1].click();
    });

    expect(onFillInput).toHaveBeenCalledTimes(1);
    expect(onFillInput).toHaveBeenCalledWith('检查类型错误');
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(capsuleButtons()).toHaveLength(0);
  });

  it('用户开始输入（draftText 非空）时自动隐藏，清空草稿也不会复现旧建议', async () => {
    const onFillInput = vi.fn();
    const onDismiss = vi.fn();
    const suggestions = ['补充回归测试', '运行 lint'];

    await renderCapsules({
      conversationId: 'conv-1',
      suggestions,
      draftText: '',
      onFillInput,
      onDismiss,
    });
    expect(capsuleButtons()).toHaveLength(2);

    await renderCapsules({
      conversationId: 'conv-1',
      suggestions,
      draftText: '我',
      onFillInput,
      onDismiss,
    });
    expect(capsuleButtons()).toHaveLength(0);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onFillInput).not.toHaveBeenCalled();

    // 删除输入后旧胶囊保持隐藏
    await renderCapsules({
      conversationId: 'conv-1',
      suggestions,
      draftText: '',
      onFillInput,
      onDismiss,
    });
    expect(capsuleButtons()).toHaveLength(0);
  });

  it('切换会话时自动隐藏，新会话收到新一轮建议后再显示', async () => {
    const onFillInput = vi.fn();
    const onDismiss = vi.fn();
    const suggestions = ['检查分层依赖', '运行 typecheck'];

    await renderCapsules({
      conversationId: 'conv-a',
      suggestions,
      onFillInput,
      onDismiss,
    });
    expect(capsuleButtons()).toHaveLength(2);

    // 切到会话 B（即使旧建议尚未清空也立即隐藏）
    await renderCapsules({
      conversationId: 'conv-b',
      suggestions,
      onFillInput,
      onDismiss,
    });
    expect(capsuleButtons()).toHaveLength(0);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // 会话 B 收到新的建议列表后重新显示
    await renderCapsules({
      conversationId: 'conv-b',
      suggestions: ['查看新会话变更'],
      onFillInput,
      onDismiss,
    });
    expect(capsuleButtons().map((b) => b.textContent)).toEqual(['查看新会话变更']);
  });

  it('running 为 true 或有效建议为空时不渲染', async () => {
    await renderCapsules({
      conversationId: 'conv-1',
      suggestions: ['运行测试'],
      running: true,
      onFillInput: vi.fn(),
    });
    expect(capsuleButtons()).toHaveLength(0);

    await renderCapsules({
      conversationId: 'conv-1',
      suggestions: ['谢谢', '```ts'],
      running: false,
      onFillInput: vi.fn(),
    });
    expect(capsuleButtons()).toHaveLength(0);
  });
});
