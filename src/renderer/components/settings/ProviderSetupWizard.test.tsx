import type { AgySettings } from '@shared/agy/types';
import type { OauthAccount, OauthAccountUsage, OauthProviderInfo } from '@shared/types';
import { parseHTML } from 'linkedom';
import { act, type ChangeEvent, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OauthLoginFlowState } from '@/components/oauth/useOauthLoginFlow';
import type { ProviderApiFormValue } from './ProviderApiForm';
import { ProviderSetupWizard } from './ProviderSetupWizard';

const codexAccount: OauthAccount = {
  key: 'openai-codex:alice',
  providerId: 'openai-codex',
  email: 'alice@example.com',
  plan: 'plus',
};

const codexProvider: OauthProviderInfo = {
  id: 'openai-codex',
  name: 'OpenAI',
  accounts: [codexAccount],
  supportsMultipleAccounts: true,
  models: [],
};

const ultraProvider: OauthProviderInfo = {
  id: 'google-ai-ultra',
  name: 'Google AI Ultra',
  accounts: [],
  supportsMultipleAccounts: false,
  models: [],
};

const harness = vi.hoisted(() => ({
  providers: [] as unknown[],
  agy: undefined as AgySettings | undefined,
  addProviders: vi.fn(),
  setAgy: vi.fn(),
  flowState: { phase: 'idle' } as OauthLoginFlowState,
  flowStart: vi.fn(),
  flowReset: vi.fn(),
  flowCancel: vi.fn(),
  flowRetry: vi.fn(),
  flowReopen: vi.fn(),
  flowRespond: vi.fn(),
  flowAttach: vi.fn(),
  refreshOauthCredentialState: vi.fn(async () => {}),
  listOauth: vi.fn<() => Promise<OauthProviderInfo[]>>(),
  oauthLogout: vi.fn<(key: string) => Promise<void>>(),
  oauthImportCodex: vi.fn(),
  oauthAccountUsage: vi.fn<(key: string) => Promise<OauthAccountUsage>>(),
  lastDialogOnOpenChange: null as ((open: boolean) => void) | null,
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params
        ? Object.entries(params).reduce(
            (text, [name, value]) => text.replaceAll(`{{${name}}}`, String(value)),
            key
          )
        : key,
  }),
}));

vi.mock('@/stores/settings', () => {
  const getState = () => ({
    providers: harness.providers,
    agy: harness.agy,
    addProviders: harness.addProviders,
    setAgy: harness.setAgy,
  });
  return {
    useSettingsStore: Object.assign(
      (selector: (state: ReturnType<typeof getState>) => unknown) => selector(getState()),
      { getState }
    ),
  };
});

vi.mock('@/components/oauth/OauthCredentialBootstrap', () => ({
  refreshOauthCredentialState: () => harness.refreshOauthCredentialState(),
}));

vi.mock('@/components/oauth/useOauthLoginFlow', () => ({
  useOauthLoginFlow: () => ({
    state: harness.flowState,
    attach: harness.flowAttach,
    start: harness.flowStart,
    cancel: harness.flowCancel,
    retry: harness.flowRetry,
    reopen: harness.flowReopen,
    respond: harness.flowRespond,
    reset: harness.flowReset,
  }),
}));

vi.mock('@/components/oauth/OauthLoginStep', () => ({
  OauthLoginStep: ({
    flow,
    providerLabel,
    onBack,
  }: {
    flow: { state: OauthLoginFlowState };
    providerLabel: string;
    onBack?: () => void;
  }) => (
    <div data-oauth-login-step="" data-phase={flow.state.phase} data-provider={providerLabel}>
      {onBack && (
        <button type="button" data-login-back="" onClick={onBack}>
          Back
        </button>
      )}
    </div>
  ),
}));

vi.mock('./ProviderApiForm', () => ({
  ProviderApiForm: ({
    layout,
    activeSection,
    catalogId,
    initialValue,
    onCancel,
    onSave,
  }: {
    layout?: string;
    activeSection?: string;
    catalogId?: string;
    initialValue: ProviderApiFormValue;
    onCancel: () => void;
    onSave: (value: ProviderApiFormValue, seenModelIds: ReadonlySet<string>) => void;
  }) => (
    <div
      data-provider-api-form=""
      data-layout={layout ?? ''}
      data-active-section={activeSection ?? ''}
      data-catalog-id={catalogId ?? ''}
      data-initial-name={initialValue.name}
    >
      <button type="button" data-form-cancel="" onClick={onCancel}>
        Cancel
      </button>
      <button
        type="button"
        data-form-save=""
        onClick={() =>
          onSave(
            {
              ...initialValue,
              name: initialValue.name || 'Saved Custom',
              apiKey: 'sk-test',
            },
            new Set(['model-a'])
          )
        }
      >
        Save
      </button>
    </div>
  ),
}));

vi.mock('./AgyCliSettings', () => ({
  AgyCliSettings: () => <div data-agy-cli-settings="">AgyCliSettings</div>,
}));

vi.mock('@/components/ui/dialog', () => {
  const Wrap = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange?: (open: boolean) => void;
      children: ReactNode;
    }) => {
      harness.lastDialogOnOpenChange = onOpenChange ?? null;
      return open ? <div data-dialog="">{children}</div> : null;
    },
    DialogContent: Wrap,
    DialogPopup: Wrap,
    DialogHeader: Wrap,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    DialogPanel: Wrap,
    DialogFooter: Wrap,
  };
});

vi.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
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

vi.mock('@/components/ui/input-group', () => ({
  InputGroup: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  InputGroupAddon: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  InputGroupInput: ({
    size: _size,
    onChange,
    ...props
  }: Omit<ComponentProps<'input'>, 'size'> & { size?: string }) => (
    <input
      {...props}
      onChange={onChange}
      onInput={(event) =>
        onChange?.({ ...event, target: event.currentTarget } as ChangeEvent<HTMLInputElement>)
      }
    />
  ),
}));

let container: HTMLElement;
let root: Root;

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

beforeEach(() => {
  harness.providers = [];
  harness.agy = undefined;
  harness.addProviders.mockReset();
  harness.setAgy.mockReset();
  harness.flowState = { phase: 'idle' };
  harness.flowStart.mockReset();
  harness.flowReset.mockReset();
  harness.flowCancel.mockReset();
  harness.flowRetry.mockReset();
  harness.flowReopen.mockReset();
  harness.flowRespond.mockReset();
  harness.flowAttach.mockReset();
  harness.refreshOauthCredentialState.mockClear();
  harness.listOauth.mockReset();
  harness.listOauth.mockResolvedValue([codexProvider, ultraProvider]);
  harness.oauthLogout.mockReset();
  harness.oauthLogout.mockResolvedValue();
  harness.oauthImportCodex.mockReset();
  harness.oauthImportCodex.mockResolvedValue({ status: 'not-found' });
  harness.oauthAccountUsage.mockReset();
  harness.oauthAccountUsage.mockImplementation(async (key) => ({ key, windows: [] }));
  harness.lastDialogOnOpenChange = null;

  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const win = dom.window as unknown as Window & { electronAPI?: unknown };
  Object.assign(win, {
    electronAPI: {
      providers: {
        listOauth: harness.listOauth,
        oauthLogout: harness.oauthLogout,
        oauthImportCodex: harness.oauthImportCodex,
        oauthAccountUsage: harness.oauthAccountUsage,
      },
    },
  });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.HTMLElement);
  vi.stubGlobal('Event', dom.Event);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('ProviderSetupWizard', () => {
  it('opens directly into the first provider API form with inline layout and saves single-method providers without an extra method step', async () => {
    const onOpenChange = vi.fn();
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={onOpenChange} />);
    });
    await flushMicrotasks();

    const initialForm = container.querySelector('[data-provider-api-form]');
    expect(initialForm?.getAttribute('data-catalog-id')).toBe('__custom');
    expect(initialForm?.getAttribute('data-layout')).toBe('inline');
    expect(initialForm?.getAttribute('data-active-section')).toBe('all');
    expect(container.querySelectorAll('button[role="tab"]').length).toBe(0);

    const deepseekRow = container.querySelector(
      'button[data-provider-id="deepseek"]'
    ) as HTMLButtonElement | null;
    expect(deepseekRow).not.toBeNull();
    await act(async () => deepseekRow?.click());

    const deepseekForm = container.querySelector('[data-provider-api-form]');
    expect(deepseekForm?.getAttribute('data-catalog-id')).toBe('deepseek');
    expect(container.querySelectorAll('button[role="tab"]').length).toBe(0);

    const saveButton = container.querySelector('[data-form-save]') as HTMLButtonElement;
    await act(async () => saveButton.click());

    expect(harness.addProviders).toHaveBeenCalledTimes(1);
    expect(harness.addProviders.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        name: 'DeepSeek',
        catalogId: 'deepseek',
        apiKey: 'sk-test',
        knownModelIds: ['model-a'],
        enabled: true,
      }),
    ]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('shows method tabs for dual-method providers, renders connected OAuth accounts, and switches cleanly to API Key', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const openaiRow = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    expect(openaiRow?.textContent).toContain('1');
    await act(async () => openaiRow?.click());
    await flushMicrotasks();

    const tabs = [...container.querySelectorAll('button[role="tab"]')] as HTMLButtonElement[];
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(['Subscription', 'API Key']);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(container.textContent).toContain('alice@example.com');
    expect(container.textContent).toContain('Add another account');
    expect(container.textContent).toContain('Import from Codex');

    await act(async () => tabs[1]?.click());
    const form = container.querySelector('[data-provider-api-form]');
    expect(form?.getAttribute('data-catalog-id')).toBe('openai');
    expect(form?.getAttribute('data-layout')).toBe('inline');
    expect(form?.getAttribute('data-active-section')).toBe('all');
  });

  it('jumps straight into OAuth accounts and shows Google AI Ultra notice for OAuth-only providers', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const ultraRow = container.querySelector(
      'button[data-provider-id="google-ai-ultra"]'
    ) as HTMLButtonElement | null;
    expect(ultraRow).not.toBeNull();
    await act(async () => ultraRow?.click());

    expect(container.querySelectorAll('button[role="tab"]').length).toBe(0);
    expect(container.querySelector('[data-enso="google-ai-ultra-notice"]')).not.toBeNull();
    expect(container.textContent).toContain('No subscription account connected');
    expect(container.textContent).toContain('Connect subscription');
  });

  it('filters catalog by category pills and search query, and recovers via Clear filter', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const filterButtons = [
      ...container.querySelectorAll('button[aria-pressed]'),
    ] as HTMLButtonElement[];
    const subscriptionPill = filterButtons.find((btn) => btn.textContent?.includes('Subscription'));
    const cliPill = filterButtons.find((btn) => btn.textContent?.includes('Local CLI'));

    await act(async () => subscriptionPill?.click());
    expect(container.querySelector('button[data-provider-id="openai"]')).not.toBeNull();
    expect(container.querySelector('button[data-provider-id="google-ai-ultra"]')).not.toBeNull();
    expect(container.querySelector('button[data-provider-id="deepseek"]')).toBeNull();
    expect(container.querySelector('button[data-provider-id="agy"]')).toBeNull();

    await act(async () => cliPill?.click());
    expect(container.querySelector('button[data-provider-id="agy"]')).not.toBeNull();
    expect(container.querySelector('button[data-provider-id="openai"]')).toBeNull();
    expect(container.textContent).toContain('Enable Agy CLI');

    const searchInput = container.querySelector(
      'input[aria-label="Search providers..."]'
    ) as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();
    await act(async () => {
      if (searchInput) setInputValue(searchInput, 'no-such-provider-xyz');
    });

    expect(container.textContent).toContain('No results');
    const clearButton = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Clear filter'
    ) as HTMLButtonElement | undefined;
    expect(clearButton).toBeDefined();
    await act(async () => clearButton?.click());

    expect(container.querySelector('button[data-provider-id="deepseek"]')).not.toBeNull();
    expect(container.querySelector('button[data-provider-id="agy"]')).not.toBeNull();
  });

  it('enables Agy CLI on demand and renders AgyCliSettings inline once added', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const agyRow = container.querySelector(
      'button[data-provider-id="agy"]'
    ) as HTMLButtonElement | null;
    await act(async () => agyRow?.click());

    expect(container.querySelector('[data-agy-cli-settings]')).toBeNull();
    const enableButton = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Enable Agy CLI'
    ) as HTMLButtonElement | undefined;
    expect(enableButton).toBeDefined();

    await act(async () => enableButton?.click());
    expect(harness.setAgy).toHaveBeenCalledWith({
      added: true,
      binaryPath: '',
      skipPermissions: false,
    });

    harness.agy = { added: true, binaryPath: '', skipPermissions: false };
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    expect(container.querySelector('[data-agy-cli-settings]')).not.toBeNull();
  });

  it('locks provider switching, tabs, and closing while an OAuth flow is running', async () => {
    const onOpenChange = vi.fn();
    harness.flowState = {
      phase: 'running',
      providerId: 'openai-codex',
      binding: { host: 'provider-wizard', flowId: 'f1', ownerWebContentsId: 1 },
      locator: { host: 'provider-wizard', flowId: 'f1', ownerWebContentsId: 1 },
      progress: 'Starting login...',
      lastProgress: 'Starting login...',
      authUrl: null,
      fullAuthUrl: null,
      userCode: null,
      prompt: null,
    };

    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={onOpenChange} />);
    });
    await flushMicrotasks();

    const openaiRow = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    expect(openaiRow?.disabled).toBe(true);

    for (const pill of container.querySelectorAll('button[aria-pressed]')) {
      expect((pill as HTMLButtonElement).disabled).toBe(true);
    }

    await act(async () => {
      harness.lastDialogOnOpenChange?.(false);
    });
    expect(onOpenChange).not.toHaveBeenCalled();

    const searchInput = container.querySelector(
      'input[aria-label="Search providers..."]'
    ) as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();
    await act(async () => {
      if (searchInput) setInputValue(searchInput, 'google-ai-ultra');
    });
    expect(container.querySelector('button[data-provider-id="deepseek"]')).not.toBeNull();

    harness.flowState = { phase: 'idle' };
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={onOpenChange} />);
    });
    await act(async () => openaiRow?.click());

    harness.flowState = {
      phase: 'error',
      providerId: 'openai-codex',
      message: 'Login timed out',
    };
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={onOpenChange} />);
    });

    expect(container.querySelector('[data-oauth-login-step]')?.getAttribute('data-phase')).toBe(
      'error'
    );
    const doneButton = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Done'
    );
    expect(doneButton).toBeUndefined();

    const backButton = container.querySelector('[data-login-back]') as HTMLButtonElement;
    await act(async () => backButton.click());
    expect(harness.flowReset).toHaveBeenCalled();
  });

  it('resets OAuth error on search and never leaks an error from one OAuth provider onto another', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const openaiRow = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    await act(async () => openaiRow?.click());

    harness.flowState = {
      phase: 'error',
      providerId: 'openai-codex',
      message: 'Login timed out',
    };
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    expect(container.querySelector('[data-oauth-login-step]')?.getAttribute('data-provider')).toBe(
      'OpenAI'
    );

    harness.flowReset.mockClear();
    const searchInput = container.querySelector(
      'input[aria-label="Search providers..."]'
    ) as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();
    await act(async () => {
      if (searchInput) setInputValue(searchInput, 'google-ai-ultra');
    });

    expect(harness.flowReset).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-oauth-login-step]')).toBeNull();
    expect(container.textContent).toContain('Connect subscription');
    const doneButton = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Done'
    );
    expect(doneButton).toBeDefined();
  });

  it('keeps onChanged stable across search rerenders so oauthAccountUsage is not re-triggered', async () => {
    harness.oauthAccountUsage.mockImplementation(() => new Promise<OauthAccountUsage>(() => {}));

    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const openaiRow = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    await act(async () => openaiRow?.click());
    await flushMicrotasks();

    expect(harness.oauthAccountUsage).toHaveBeenCalledTimes(1);

    const searchInput = container.querySelector(
      'input[aria-label="Search providers..."]'
    ) as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();
    await act(async () => {
      if (searchInput) setInputValue(searchInput, 'open');
    });
    await act(async () => {
      if (searchInput) setInputValue(searchInput, 'openai');
    });

    expect(harness.oauthAccountUsage).toHaveBeenCalledTimes(1);
  });

  it('keeps the user on the API Key form if listOauth resolves after selecting a provider', async () => {
    let resolveOauth!: (infos: OauthProviderInfo[]) => void;
    harness.listOauth.mockImplementationOnce(
      () =>
        new Promise<OauthProviderInfo[]>((resolve) => {
          resolveOauth = resolve;
        })
    );

    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });

    const openaiRow = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    expect(openaiRow).not.toBeNull();
    await act(async () => openaiRow?.click());

    expect(
      container.querySelector('[data-provider-api-form]')?.getAttribute('data-catalog-id')
    ).toBe('openai');

    await act(async () => {
      resolveOauth([codexProvider]);
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(
      container.querySelector('[data-provider-api-form]')?.getAttribute('data-catalog-id')
    ).toBe('openai');
    const tabs = [...container.querySelectorAll('button[role="tab"]')] as HTMLButtonElement[];
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(['Subscription', 'API Key']);
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');

    await act(async () => tabs[0]?.click());
    expect(container.querySelector('[data-provider-api-form]')).toBeNull();
    expect(container.textContent).toContain('alice@example.com');
  });

  it('displays load error with Retry and recovers when listOauth succeeds', async () => {
    harness.listOauth.mockRejectedValueOnce(new Error('IPC unavailable'));
    harness.listOauth.mockResolvedValueOnce([codexProvider]);

    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('Could not load subscription providers');
    expect(container.textContent).toContain('IPC unavailable');
    expect(container.querySelector('[data-provider-api-form]')).not.toBeNull();

    const retryButton = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Retry'
    ) as HTMLButtonElement | undefined;
    expect(retryButton).toBeDefined();

    await act(async () => retryButton?.click());
    await flushMicrotasks();

    expect(container.textContent).not.toContain('Could not load subscription providers');
    expect(container.querySelector('button[data-provider-id="openai"]')?.textContent).toContain(
      '1'
    );
  });

  it('supports logging out and importing from Codex inside OauthProviderAccounts', async () => {
    const imported: OauthAccount = {
      key: 'openai-codex:bob',
      providerId: 'openai-codex',
      email: 'bob@example.com',
    };
    harness.oauthImportCodex.mockResolvedValueOnce({ status: 'imported', account: imported });

    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const openaiRow = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    await act(async () => openaiRow?.click());
    await flushMicrotasks();

    const importButton = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Import from Codex')
    ) as HTMLButtonElement | undefined;
    expect(importButton).toBeDefined();
    await act(async () => importButton?.click());
    await flushMicrotasks();

    expect(harness.oauthImportCodex).toHaveBeenCalledTimes(1);
    expect(harness.addProviders).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'OpenAI (bob@example.com)',
        oauthAccountKey: 'openai-codex:bob',
      }),
    ]);

    const logoutButton = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Log out')
    ) as HTMLButtonElement | undefined;
    expect(logoutButton).toBeDefined();
    await act(async () => logoutButton?.click());
    await flushMicrotasks();

    expect(harness.oauthLogout).toHaveBeenCalledWith('openai-codex:alice');
    expect(harness.refreshOauthCredentialState).toHaveBeenCalled();
  });
});
