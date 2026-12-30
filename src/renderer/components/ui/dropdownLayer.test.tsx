// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Z_INDEX } from '@/lib/z-index';
import { Dialog, DialogContent } from './dialog';
import { Menu, MenuItem, MenuPopup, MenuTrigger } from './menu';
import { Popover, PopoverPopup, PopoverTrigger } from './popover';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from './select';
import { Sheet, SheetContent } from './sheet';

vi.mock('@/hooks/useTrafficLightsGuard', () => ({ useTrafficLightsGuard: () => {} }));
vi.mock('@/hooks/useOverlayGuard', () => ({ OverlayGuardHost: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function renderIntoBody(element: React.ReactElement): () => void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(element);
  });
  return () => {
    act(() => {
      root.unmount();
    });
    host.remove();
  };
}

function positionerZIndex(slot: string): number {
  const node = document.querySelector(`[data-slot="${slot}"]`) as HTMLElement | null;
  expect(node, `expected [data-slot="${slot}"] to mount`).not.toBeNull();
  return Number(node?.style.zIndex);
}

describe('DropdownLayer automatic modal z-index', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it('lifts Select, Popover, and Menu above DialogContent without explicit zIndex props', () => {
    cleanups.push(
      renderIntoBody(
        <Dialog open>
          <DialogContent>
            <Select open value="a" items={{ a: 'Alpha' }}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="a">Alpha</SelectItem>
              </SelectPopup>
            </Select>
            <Popover open>
              <PopoverTrigger>Open</PopoverTrigger>
              <PopoverPopup>Body</PopoverPopup>
            </Popover>
            <Menu open>
              <MenuTrigger>Menu</MenuTrigger>
              <MenuPopup>
                <MenuItem>Item</MenuItem>
              </MenuPopup>
            </Menu>
          </DialogContent>
        </Dialog>
      )
    );

    expect(positionerZIndex('select-positioner')).toBe(Z_INDEX.DROPDOWN_IN_MODAL);
    expect(positionerZIndex('popover-positioner')).toBe(Z_INDEX.DROPDOWN_IN_MODAL);
    expect(positionerZIndex('menu-positioner')).toBe(Z_INDEX.DROPDOWN_IN_MODAL);
  });

  it('lifts Select, Popover, and Menu above nested dialogs automatically', () => {
    cleanups.push(
      renderIntoBody(
        <Dialog open>
          <DialogContent zIndexLevel="nested">
            <Select open value="a" items={{ a: 'Alpha' }}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="a">Alpha</SelectItem>
              </SelectPopup>
            </Select>
            <Popover open>
              <PopoverTrigger>Open</PopoverTrigger>
              <PopoverPopup>Body</PopoverPopup>
            </Popover>
            <Menu open>
              <MenuTrigger>Menu</MenuTrigger>
              <MenuPopup>
                <MenuItem>Item</MenuItem>
              </MenuPopup>
            </Menu>
          </DialogContent>
        </Dialog>
      )
    );

    expect(positionerZIndex('select-positioner')).toBe(Z_INDEX.DROPDOWN_IN_NESTED_MODAL);
    expect(positionerZIndex('popover-positioner')).toBe(Z_INDEX.DROPDOWN_IN_NESTED_MODAL);
    expect(positionerZIndex('menu-positioner')).toBe(Z_INDEX.DROPDOWN_IN_NESTED_MODAL);
  });

  it('Dialog / Popover / Sheet 浮层内容允许划选复制', () => {
    cleanups.push(
      renderIntoBody(
        <Dialog open>
          <DialogContent>dialog body</DialogContent>
        </Dialog>
      )
    );
    cleanups.push(
      renderIntoBody(
        <Popover open>
          <PopoverTrigger>Open</PopoverTrigger>
          <PopoverPopup>popover body</PopoverPopup>
        </Popover>
      )
    );
    cleanups.push(
      renderIntoBody(
        <Sheet open>
          <SheetContent>sheet body</SheetContent>
        </Sheet>
      )
    );

    for (const slot of ['dialog-popup', 'popover-popup', 'sheet-popup']) {
      expect(document.querySelector(`[data-slot="${slot}"]`)?.className.split(/\s+/)).toContain(
        'select-text'
      );
    }
  });
});
