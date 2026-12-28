// @vitest-environment jsdom
import { act, Children, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HireCoworkerDialog } from './HireCoworkerDialog';

const harness = vi.hoisted(() => ({
  t: (key: string) => key,
  sessions: {
    conversations: {} as Record<string, unknown>,
    hireCoworker: vi.fn(async () => null as string | null),
  },
  settings: {
    agentTypes: [] as unknown[],
    disabledBuiltinAgentTypes: [] as string[],
    projects: [{ id: 'project', name: 'Enso App', path: '/workspace' }],
  },
  inputOnChange: undefined as ((event: { target: { value: string } }) => void) | undefined,
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: harness.t }) }));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: Object.assign(
    (selector: (state: typeof harness.sessions) => unknown) => selector(harness.sessions),
    { getState: () => harness.sessions }
  ),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: typeof harness.settings) => unknown) =>
    selector(harness.settings),
}));
vi.mock('@/components/ui/dialog', () => {
  const Wrap = ({ children }: { children?: ReactNode }) =>
    createElement('div', null, ...Children.toArray(children));
  return {
    Dialog: Wrap,
    DialogContent: Wrap,
    DialogHeader: Wrap,
    DialogTitle: Wrap,
    DialogPanel: Wrap,
    DialogFooter: Wrap,
  };
});
vi.mock('@/components/ui/field', () => ({
  Field: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, ...Children.toArray(children)),
  FieldLabel: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));
vi.mock('@/components/ui/input', () => ({
  Input: ({
    value,
    placeholder,
    onChange,
  }: {
    value: string;
    placeholder?: string;
    onChange: (event: { target: { value: string } }) => void;
  }) => {
    harness.inputOnChange = onChange;
    return createElement('input', { value, placeholder, readOnly: true });
  },
}));
vi.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => createElement('button', { type: 'button', onClick, disabled }, children),
}));
vi.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, ...Children.toArray(children)),
  SelectTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, ...Children.toArray(children)),
  SelectValue: () => null,
  SelectPopup: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, ...Children.toArray(children)),
  SelectItem: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, ...Children.toArray(children)),
}));

let root: Root;
let host: HTMLDivElement;
let onClose: () => void;

const renderDialog = async () => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(HireCoworkerDialog, { parentId: 'parent', onClose }));
  });
};

const nameInput = () => host.querySelector('input') as HTMLInputElement;
const buttonByText = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === text
  );

describe('HireCoworkerDialog', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    harness.inputOnChange = undefined;
    harness.sessions.hireCoworker.mockReset().mockResolvedValue(null);
    harness.sessions.conversations = {
      parent: { id: 'parent', projectId: 'project', title: 'Fix login bug', started: true },
    };
    onClose = vi.fn<() => void>();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('prefills a generated default name when the dialog opens', async () => {
    await renderDialog();
    expect(nameInput().value).toBe('fix-login-bug');
    expect(buttonByText('Hire')?.disabled).toBe(false);
  });

  it('keeps the default name editable and submits the user name', async () => {
    await renderDialog();
    await act(async () => {
      harness.inputOnChange?.({ target: { value: '  custom-name  ' } });
    });
    await act(async () => {
      buttonByText('Hire')?.click();
    });
    await vi.waitFor(() =>
      expect(harness.sessions.hireCoworker).toHaveBeenCalledWith('parent', 'custom-name', undefined)
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('generates a fallback name instead of blocking when the field is cleared', async () => {
    await renderDialog();
    await act(async () => {
      harness.inputOnChange?.({ target: { value: '   ' } });
    });
    expect(buttonByText('Hire')?.disabled).toBe(false);
    await act(async () => {
      buttonByText('Hire')?.click();
    });
    await vi.waitFor(() =>
      expect(harness.sessions.hireCoworker).toHaveBeenCalledWith(
        'parent',
        'fix-login-bug',
        undefined
      )
    );
  });

  it('prevents duplicate hires while the first request is in flight', async () => {
    let resolveHire: (value: string | null) => void = () => {};
    harness.sessions.hireCoworker.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveHire = resolve;
        })
    );
    await renderDialog();
    await act(async () => {
      buttonByText('Hire')?.click();
      buttonByText('Hire')?.click();
    });
    expect(harness.sessions.hireCoworker).toHaveBeenCalledTimes(1);
    expect(buttonByText('Hire')?.disabled).toBe(true);
    await act(async () => {
      resolveHire(null);
    });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
