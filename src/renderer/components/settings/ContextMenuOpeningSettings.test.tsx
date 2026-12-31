import type { ContextMenuOpen } from '@shared/fileOpening';
import { parseHTML } from 'linkedom';
import { act, type ChangeEvent, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextMenuOpeningSettings } from './ContextMenuOpeningSettings';

const harness = vi.hoisted(() => ({
  contextMenuOpen: [] as ContextMenuOpen,
  setContextMenuOpen: vi.fn(),
  wincExecutablePath: 'winc',
  setWincExecutablePath: vi.fn(),
  openInApps: vi.fn(),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('./kit', () => ({
  SettingsRow: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SettingsButton: ({
    disabled,
    onClick,
    children,
  }: {
    disabled?: boolean;
    onClick?: () => void;
    children?: ReactNode;
  }) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
}));
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));
vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    'aria-label'?: string;
  }) => (
    <input
      type="checkbox"
      aria-label={props['aria-label']}
      checked={checked}
      disabled={disabled}
      onChange={() => onCheckedChange?.(!checked)}
    />
  ),
}));
vi.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) => (
    <input
      {...props}
      onInput={(event) =>
        onChange?.({ ...event, target: event.currentTarget } as ChangeEvent<HTMLInputElement>)
      }
    />
  ),
}));
vi.mock('@/components/ui/dialog', () => {
  const Wrap = ({ children }: { children?: ReactNode }) => <span>{children}</span>;
  return {
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? <span role="dialog">{children}</span> : null,
    DialogPopup: Wrap,
    DialogHeader: Wrap,
    DialogTitle: Wrap,
    DialogDescription: Wrap,
    DialogPanel: Wrap,
    DialogFooter: Wrap,
  };
});
vi.mock('@/stores/settings', () => ({
  useSettingsStore: Object.assign(
    (selector: (state: unknown) => unknown) =>
      selector({
        contextMenuOpen: harness.contextMenuOpen,
        setContextMenuOpen: harness.setContextMenuOpen,
        wincExecutablePath: harness.wincExecutablePath,
        setWincExecutablePath: harness.setWincExecutablePath,
      }),
    {
      getState: () => ({
        contextMenuOpen: harness.contextMenuOpen,
        wincExecutablePath: harness.wincExecutablePath,
      }),
    }
  ),
}));

let root: Root;
let container: HTMLElement;

const render = async () => {
  await act(async () => root.render(<ContextMenuOpeningSettings />));
};
const openDialog = async () => {
  const button = [...container.querySelectorAll('button')].find(
    (element) => element.textContent === 'Configure list'
  );
  expect(button).not.toBeUndefined();
  await act(async () => button?.click());
  await act(async () => {
    await Promise.resolve();
  });
};
const input = () =>
  container.querySelector('input[aria-label="Winc executable path"]') as HTMLInputElement;
const pressEnter = (field: HTMLInputElement) => {
  const event = new window.Event('keydown', { bubbles: true });
  Object.defineProperty(event, 'key', { value: 'Enter' });
  field.dispatchEvent(event);
};

beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, {
    electronAPI: { projects: { openInApps: harness.openInApps } },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  vi.clearAllMocks();
  harness.contextMenuOpen = [];
  harness.wincExecutablePath = 'winc';
  harness.setContextMenuOpen.mockImplementation((next: ContextMenuOpen) => {
    harness.contextMenuOpen = next;
  });
  harness.setWincExecutablePath.mockImplementation((next: string) => {
    harness.wincExecutablePath = next;
  });
  harness.openInApps.mockResolvedValue([]);
  await render();
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('ContextMenuOpeningSettings Winc 配置', () => {
  it('可启用 Winc，并在找不到时给出友好提示', async () => {
    await openDialog();
    expect(container.querySelector('input[aria-label="Winc"]')).not.toBeNull();
    expect(input().value).toBe('winc');
    expect(container.textContent).toContain(
      'Winc was not found. Install Winc and add winc to PATH, or set the path to winc or winc.exe above.'
    );

    await act(async () => {
      (container.querySelector('input[aria-label="Winc"]') as HTMLInputElement).click();
    });
    expect(harness.setContextMenuOpen).toHaveBeenCalledWith([
      { id: 'winc', target: 'winc', enabled: true },
    ]);
  });

  it('路径输入只保存合法配置，非法路径显示错误且不落库', async () => {
    harness.openInApps.mockResolvedValue([{ id: 'winc', name: 'Winc', kind: 'editor' }]);
    await openDialog();
    const field = input();
    await act(async () => {
      field.value = 'winc --wait';
      field.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      pressEnter(field);
    });
    expect(harness.setWincExecutablePath).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'Enter winc or an absolute path to the Winc executable.'
    );

    await act(async () => {
      field.value = '/opt/Winc Tools/winc';
      field.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      pressEnter(field);
    });
    expect(harness.setWincExecutablePath).toHaveBeenCalledWith('/opt/Winc Tools/winc');
  });
});
