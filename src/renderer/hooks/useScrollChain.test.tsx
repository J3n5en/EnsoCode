// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useScrollChain } from './useScrollChain';

afterEach(() => {
  document.body.innerHTML = '';
});

it('异步加载后才出现的列表，到边界的滚轮仍交给外层滚动区', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let setShown: (shown: boolean) => void = () => {};
  function Host() {
    const [shown, set] = useState(false);
    setShown = set;
    const listRef = useScrollChain<HTMLDivElement>();
    return (
      <div data-slot="scroll-area-viewport">
        {shown && <div data-testid="list" ref={listRef} />}
      </div>
    );
  }
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<Host />));
  const outer = host.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
  const scrollBy = vi.fn();
  if (outer) outer.scrollBy = scrollBy;
  const wheel = () => {
    const event = new WheelEvent('wheel', { deltaY: 40, cancelable: true });
    host.querySelector('[data-testid="list"]')?.dispatchEvent(event);
    return event;
  };

  // 列表晚于首帧挂载（如拉取模型后才渲染）；jsdom 里尺寸全为 0，内层天然处在底部边界
  await act(async () => setShown(true));
  expect(wheel().defaultPrevented).toBe(true);
  expect(scrollBy).toHaveBeenCalledExactlyOnceWith({ top: 40 });

  // 卸载后重新挂载的新节点同样接上，且只接一次
  await act(async () => setShown(false));
  await act(async () => setShown(true));
  scrollBy.mockClear();
  wheel();
  expect(scrollBy).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
});
