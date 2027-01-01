// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({ useSettingsStore: () => undefined }));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => undefined }));
vi.mock('@/stores/sidePanel', () => {
  const useSidePanelStore = Object.assign(() => undefined, {
    getState: () => ({ clearNewTabMenuPrompt: vi.fn() }),
  });
  return { useSidePanelStore };
});
vi.mock('@/stores/plugins', () => ({ usePluginsStore: () => undefined }));
vi.mock('@/components/app/WindowChrome', () => ({ useWindowChromeKind: () => 'mac' }));
vi.mock('@/components/secretary/useSecretaryFace', () => ({ useSecretaryName: () => 'Secretary' }));
vi.mock('./ChangesView', () => ({ ChangesView: () => null }));
vi.mock('./FilesView', () => ({ FilesView: () => null }));
vi.mock('./TerminalView', () => ({ TerminalView: () => null }));
vi.mock('./BtwView', () => ({ BtwView: () => null }));

import { NewTabMenu } from './SidePanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe('NewTabMenu side questions group', () => {
  it('渲染已有支线提问分组时不因缺少 MenuGroup 崩溃，点击条目可重开对应支线', async () => {
    const onOpenSideQuestion = vi.fn();
    await act(async () => {
      root.render(
        <NewTabMenu
          onNewBtw={vi.fn()}
          existingSideQuestions={[
            { id: 'sq-1', title: '冷会话回退细节' },
            { id: 'sq-2', title: '软护栏规则' },
          ]}
          onOpenSideQuestion={onOpenSideQuestion}
        />
      );
    });

    const trigger = container.querySelector('button');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const items = [...document.querySelectorAll('[role="menuitem"]')];
    const target = items.find((node) => node.textContent?.includes('冷会话回退细节'));
    expect(target).toBeTruthy();
    expect(items.some((node) => node.textContent?.includes('软护栏规则'))).toBe(true);
    await act(async () => {
      target!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onOpenSideQuestion).toHaveBeenCalledWith('sq-1', '冷会话回退细节');
  });

  it('compact 触发按钮只显示图标，保留 Tooltip 与 aria-label', async () => {
    await act(async () => {
      root.render(<NewTabMenu compact onNewBtw={vi.fn()} />);
    });
    const trigger = container.querySelector('button');
    expect(trigger?.getAttribute('aria-label')).toBe('New tab');
    expect(trigger?.getAttribute('title')).toBe('New tab');
    expect(trigger?.textContent?.trim()).toBe('');
    expect(trigger?.querySelector('svg.lucide-plus')).not.toBeNull();
  });
});
