// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangeFileMenu } from './changeFileMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const popup = () => document.querySelector('[data-slot="context-menu-popup"]');

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function rightClick(target: Element) {
  return act(async () => {
    target.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: 40,
        clientY: 40,
      })
    );
  });
}

async function render(ui: ReactElement) {
  await act(async () => {
    root.render(ui);
  });
  await flush();
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const ENTRIES = [
  { id: 'copyPath' as const, label: 'Copy Path' },
  { id: 'discard' as const, label: 'Discard changes', variant: 'destructive' as const },
];

function menu(onAction = () => undefined, onToggle = () => undefined) {
  return (
    <ChangeFileMenu entries={ENTRIES} onAction={onAction}>
      <button type="button" onClick={onToggle}>
        src/a.ts
      </button>
    </ChangeFileMenu>
  );
}

describe('ChangeFileMenu 在真实菜单组件下的交互', () => {
  it('右键弹出菜单，条目来自 entries', async () => {
    await render(menu());
    expect(popup()).toBeNull();
    await rightClick(container.querySelector('button') as Element);
    await flush();
    expect(popup()).not.toBeNull();
    expect(
      [...document.querySelectorAll('[data-change-file-action]')].map((item) =>
        item.getAttribute('data-change-file-action')
      )
    ).toEqual(['copyPath', 'discard']);
  });

  it('Esc 关闭菜单', async () => {
    await render(menu());
    await rightClick(container.querySelector('button') as Element);
    await flush();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(popup()).toBeNull();
  });

  it('点菜单项触发对应动作并收起', async () => {
    const onAction = vi.fn();
    await render(menu(onAction));
    await rightClick(container.querySelector('button') as Element);
    await flush();
    const item = document.querySelector('[data-change-file-action="discard"]') as HTMLElement;
    await act(async () => {
      item.click();
    });
    await flush();
    expect(onAction).toHaveBeenCalledWith('discard');
    expect(popup()).toBeNull();
  });

  it('左键仍然走行本身的 onClick，不弹菜单', async () => {
    const onToggle = vi.fn();
    await render(menu(() => undefined, onToggle));
    await act(async () => {
      (container.querySelector('button') as HTMLElement).click();
    });
    await flush();
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(popup()).toBeNull();
  });

  it('右键与点菜单项都不触发行本身的折叠', async () => {
    const onAction = vi.fn();
    const onToggle = vi.fn();
    await render(menu(onAction, onToggle));
    const row = container.querySelector('button') as HTMLElement;
    await act(async () => {
      row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }));
      row.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 2 }));
    });
    await rightClick(row);
    await flush();
    const item = document.querySelector('[data-change-file-action="copyPath"]') as HTMLElement;
    await act(async () => {
      item.click();
    });
    await flush();
    expect(onAction).toHaveBeenCalledWith('copyPath');
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('挂在 shadow DOM 里也能右键弹出（CodeView 的 header 就是这么挂的）', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const shadowRoot = host.attachShadow({ mode: 'open' });
    const mount = document.createElement('div');
    shadowRoot.append(mount);
    const shadowRoot2 = createRoot(mount);
    await act(async () => {
      shadowRoot2.render(createPortal(menu(), mount));
    });
    await flush();
    await rightClick(shadowRoot.querySelector('button') as Element);
    await flush();
    expect(popup()).not.toBeNull();
    act(() => shadowRoot2.unmount());
    host.remove();
  });
});
