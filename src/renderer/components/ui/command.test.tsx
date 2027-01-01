// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandDialog, CommandDialogPopup } from './command';

vi.mock('@/hooks/useOverlayGuard', () => ({ OverlayGuardHost: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('CommandDialogPopup drag region', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it('遮罩与弹窗自身声明 no-drag，覆盖标题栏拖拽区时不拖走窗口', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(
        <CommandDialog open>
          <CommandDialogPopup>body</CommandDialogPopup>
        </CommandDialog>
      );
    });
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    const backdrop = document.querySelector('[data-slot="command-dialog-backdrop"]');
    const popup = document.querySelector('[data-slot="command-dialog-popup"]');
    expect(backdrop?.className.split(/\s+/)).toContain('no-drag');
    expect(popup?.className.split(/\s+/)).toContain('no-drag');
  });
});
