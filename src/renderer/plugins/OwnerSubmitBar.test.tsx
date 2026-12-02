// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => params?.[name] ?? ''),
  }),
}));

import { isTrustedActivation, OwnerSubmitBar } from './OwnerSubmitBar';

async function renderBar(props: { onSend(): void; onCancel(): void; error?: string | null }) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <OwnerSubmitBar
        summary="发周报"
        payloadJson='{"a":1}'
        busy={false}
        error={props.error ?? null}
        onSend={props.onSend}
        onCancel={props.onCancel}
      />
    )
  );
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((b) => b.textContent === label);
  /** 页面脚本能造出来的点击：dispatchEvent 与 element.click() 的事件 isTrusted 都是 false */
  const scriptClick = async (label: string, how: 'dispatch' | 'click' = 'dispatch') => {
    const target = button(label);
    if (!target) throw new Error(`没有按钮 ${label}`);
    await act(async () => {
      if (how === 'click') target.click();
      else target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };
  return { host, button, scriptClick, unmount: () => act(async () => root.unmount()) };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('宿主确认条', () => {
  it('画在宿主 DOM 里：摘要、发送、取消，数据可展开核对', async () => {
    const bar = await renderBar({ onSend: vi.fn(), onCancel: vi.fn() });
    expect(bar.host.textContent).toContain('Submit to secretary: 发周报');
    expect(bar.button('Send')).toBeDefined();
    expect(bar.host.textContent).not.toContain('{"a":1}');
    await bar.scriptClick('View data');
    expect(bar.host.textContent).toContain('{"a":1}');
    await bar.unmount();
  });

  it('脚本模拟的点击不能替用户按「发送」，取消不受限', async () => {
    const onSend = vi.fn();
    const onCancel = vi.fn();
    const bar = await renderBar({ onSend, onCancel });
    await bar.scriptClick('Send');
    await bar.scriptClick('Send', 'click');
    expect(onSend).not.toHaveBeenCalled();
    await bar.scriptClick('Cancel');
    expect(onCancel).toHaveBeenCalledOnce();
    await bar.unmount();
  });

  it('只认浏览器生成的真实点击', () => {
    expect(isTrustedActivation({ isTrusted: true })).toBe(true);
    expect(isTrustedActivation({ isTrusted: false })).toBe(false);
  });

  it('提交失败后显示原因，发送按钮不再可点', async () => {
    const bar = await renderBar({
      onSend: vi.fn(),
      onCancel: vi.fn(),
      error: '秘书没有勾选这个插件',
    });
    expect(bar.host.textContent).toContain('秘书没有勾选这个插件');
    expect(bar.button('Send')?.disabled).toBe(true);
    await bar.unmount();
  });
});
