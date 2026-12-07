// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import { ConfirmDialog } from './ConfirmDialog';

const settle = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

afterEach(() => {
  document.body.innerHTML = '';
  delete (HTMLElement.prototype as { getAnimations?: unknown }).getAnimations;
});

// 实机：确认后弹窗还要播 200ms 退出动画，鼠标被 pointer-events:none 挡住，
// 但焦点仍在确认按钮上，连按 Enter 会再次激活它；这里用 click() 模拟这次激活
it('关闭动画播放期间再次激活确认按钮（如连按 Enter），不会再触发一次', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // 模拟浏览器里 200ms 的退出动画：动画未结束前弹窗保持挂载
  let finishExit = () => {};
  const exit = new Promise<void>((resolve) => {
    finishExit = resolve;
  });
  (HTMLElement.prototype as { getAnimations?: unknown }).getAnimations = () => [{ finished: exit }];

  const onConfirm = vi.fn();
  let openDialog = () => {};
  function Host() {
    const [open, setOpen] = useState(false);
    openDialog = () => setOpen(true);
    return (
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete preset?"
        confirmLabel="Delete"
        onConfirm={onConfirm}
      />
    );
  }
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<Host />));
  await act(async () => openDialog());
  await settle(50);

  const confirm = () =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (node) => node.textContent === 'Delete'
    );
  await act(async () => confirm()?.click());
  await settle(30);
  expect(confirm()).toBeDefined();
  await act(async () => confirm()?.click());

  expect(onConfirm).toHaveBeenCalledTimes(1);

  finishExit();
  await settle(50);
  await act(async () => root.unmount());
});
