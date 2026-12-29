import type { AgySettings } from '@shared/agy/types';
import type { OauthAccount, OauthAccountUsage, OauthProviderInfo } from '@shared/types';
import { parseHTML } from 'linkedom';
import { act, type ChangeEvent, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OauthLoginFlowState } from '@/components/oauth/useOauthLoginFlow';
import type { ProviderApiFormValue } from './ProviderApiForm';
import { ProviderSetupWizard } from './ProviderSetupWizard';
import { PRIMARY_PROVIDER_SETUP_IDS } from './providerSetupWorkspaceModel';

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

vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    description,
    confirmLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    description?: string;
    confirmLabel: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <p>{description}</p>
        <button type="button" data-confirm-cancel="" onClick={() => onOpenChange(false)}>
          Cancel
        </button>
        <button
          type="button"
          data-confirm-accept=""
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));

vi.mock('./ProviderApiForm', async () => {
  const { useEffect, useState } = await vi.importActual<typeof import('react')>('react');
  return {
    ProviderApiForm: ({
      layout,
      activeSection,
      cancelLabel,
      catalogId,
      initialValue,
      onDirtyChange,
      onCancel,
      onSave,
    }: {
      layout?: string;
      activeSection?: string;
      cancelLabel?: string;
      catalogId?: string;
      initialValue: ProviderApiFormValue;
      onDirtyChange?: (dirty: boolean) => void;
      onCancel: () => void;
      onSave: (value: ProviderApiFormValue, seenModelIds: ReadonlySet<string>) => void;
    }) => {
      const [apiKey, setApiKey] = useState(initialValue.apiKey);
      const dirty = apiKey !== initialValue.apiKey;
      useEffect(() => {
        onDirtyChange?.(dirty);
      }, [dirty, onDirtyChange]);
      useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
      return (
        <div
          data-provider-api-form=""
          data-layout={layout ?? ''}
          data-active-section={activeSection ?? ''}
          data-cancel-label={cancelLabel ?? ''}
          data-catalog-id={catalogId ?? ''}
          data-initial-name={initialValue.name}
        >
          <input
            data-form-api-key=""
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            onInput={(event) => setApiKey(event.currentTarget.value)}
          />
          <button type="button" data-form-cancel="" onClick={onCancel}>
            {cancelLabel ?? 'Cancel'}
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
      );
    },
  };
});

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

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find(
    (btn) => btn.textContent?.trim() === text
  ) as HTMLButtonElement | undefined;
}

function findButtonContaining(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((btn) => btn.textContent?.includes(text)) as
    | HTMLButtonElement
    | undefined;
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
  it('opens on Step 1 with Custom first among 8 primary tiles, keeps extra providers collapsed until Show more, and advances to Step 2', async () => {
    const onOpenChange = vi.fn();
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={onOpenChange} />);
    });
    await flushMicrotasks();

    const moreContainer = container.querySelector('[data-more-providers]') as HTMLElement | null;
    expect(moreContainer).not.toBeNull();
    expect(moreContainer?.hasAttribute('hidden')).toBe(true);

    const visibleTiles = [...container.querySelectorAll('button[data-provider-id]')].filter(
      (btn) => !btn.closest('[hidden]')
    );
    expect(visibleTiles.map((btn) => btn.getAttribute('data-provider-id'))).toEqual([
      ...PRIMARY_PROVIDER_SETUP_IDS,
    ]);
    expect(visibleTiles[0]?.getAttribute('aria-pressed')).toBe('true');

    const openaiTile = container.querySelector('button[data-provider-id="openai"]');
    expect(openaiTile?.querySelector('[data-connected-indicator]')).not.toBeNull();

    const toggleMore = container.querySelector('[data-toggle-more]') as HTMLButtonElement | null;
    expect(toggleMore?.textContent).toContain('Show more');
    await act(async () => toggleMore?.click());
    expect(moreContainer?.hasAttribute('hidden')).toBe(false);
    expect(toggleMore?.textContent).toContain('Show less');

    const nextButton = findButtonByText('Next');
    expect(nextButton).toBeDefined();
    await act(async () => nextButton?.click());

    const form = container.querySelector('[data-provider-api-form]');
    expect(form?.getAttribute('data-catalog-id')).toBe('__custom');
    expect(form?.getAttribute('data-layout')).toBe('inline');
    expect(form?.getAttribute('data-active-section')).toBe('all');
    expect(form?.getAttribute('data-cancel-label')).toBe('Back');
    expect(container.querySelectorAll('button[role="tab"]').length).toBe(0);

    const backButton = container.querySelector('[data-form-cancel]') as HTMLButtonElement;
    await act(async () => backButton.click());
    expect(container.querySelector('[data-provider-api-form]')).toBeNull();

    const deepseekTile = container.querySelector(
      'button[data-provider-id="deepseek"]'
    ) as HTMLButtonElement | null;
    expect(deepseekTile).not.toBeNull();
    await act(async () => {
      deepseekTile?.dispatchEvent(new window.Event('dblclick', { bubbles: true }));
    });

    const deepseekForm = container.querySelector('[data-provider-api-form]');
    expect(deepseekForm?.getAttribute('data-catalog-id')).toBe('deepseek');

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

  it('shows segmented method switcher on Step 2 for dual-method providers and switches cleanly between Subscription and API Key', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const openaiTile = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    await act(async () => openaiTile?.click());
    await act(async () => findButtonByText('Next')?.click());
    await flushMicrotasks();

    const tabs = [...container.querySelectorAll('button[role="tab"]')] as HTMLButtonElement[];
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(['Subscription', 'API Key']);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(container.textContent).toContain('Connected accounts (1)');
    expect(container.textContent).toContain('alice@example.com');
    expect(container.textContent).toContain('Add another account');
    expect(container.textContent).toContain('Import from Codex');

    await act(async () => tabs[1]?.click());
    const form = container.querySelector('[data-provider-api-form]');
    expect(form?.getAttribute('data-catalog-id')).toBe('openai');
    expect(form?.getAttribute('data-layout')).toBe('inline');
    expect(form?.getAttribute('data-active-section')).toBe('all');
  });

  it('renders Google AI Ultra notice on Step 1 and Step 2, and places Connect subscription inside the empty-state block', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const toggleMore = container.querySelector('[data-toggle-more]') as HTMLButtonElement | null;
    await act(async () => toggleMore?.click());

    const ultraTile = container.querySelector(
      'button[data-provider-id="google-ai-ultra"]'
    ) as HTMLButtonElement | null;
    expect(ultraTile).not.toBeNull();
    await act(async () => ultraTile?.click());
    expect(container.querySelector('[data-enso="google-ai-ultra-notice"]')).not.toBeNull();

    await act(async () => findButtonByText('Next')?.click());

    expect(container.querySelectorAll('button[role="tab"]').length).toBe(0);
    expect(container.querySelector('[data-enso="google-ai-ultra-notice"]')).not.toBeNull();
    expect(container.textContent).toContain('No subscription account connected');
    const connectBtn = findButtonContaining('Connect subscription');
    expect(connectBtn).toBeDefined();
    expect(connectBtn?.closest('div.bg-muted\\/25')?.textContent).toContain(
      'No subscription account connected'
    );
  });

  it('searches across primary, more, and Agy CLI directly and recovers from empty results via Clear search', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const searchInput = container.querySelector(
      'input[aria-label="Search providers..."]'
    ) as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();

    await act(async () => {
      if (searchInput) setInputValue(searchInput, 'google-ai-ultra');
    });
    expect(container.querySelector('[data-more-providers]')).toBeNull();
    expect(container.querySelector('button[data-provider-id="google-ai-ultra"]')).not.toBeNull();
    expect(container.querySelector('button[data-provider-id="__custom"]')).toBeNull();

    await act(async () => {
      if (searchInput) setInputValue(searchInput, 'no-such-provider-xyz');
    });
    expect(container.textContent).toContain('No results');
    expect(findButtonByText('Next')?.disabled).toBe(true);
    expect(
      (container.querySelector('button[data-step="configure"]') as HTMLButtonElement | null)
        ?.disabled
    ).toBe(true);

    const clearButton = findButtonByText('Clear search');
    expect(clearButton).toBeDefined();
    await act(async () => clearButton?.click());

    expect(container.querySelector('button[data-provider-id="__custom"]')).not.toBeNull();
    expect(findButtonByText('Next')?.disabled).toBe(false);
  });

  it('enables Agy CLI on Step 2 and renders AgyCliSettings inline once added', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const searchInput = container.querySelector(
      'input[aria-label="Search providers..."]'
    ) as HTMLInputElement | null;
    await act(async () => {
      if (searchInput) setInputValue(searchInput, 'agy cli');
    });

    const agyTile = container.querySelector(
      'button[data-provider-id="agy"]'
    ) as HTMLButtonElement | null;
    expect(agyTile).not.toBeNull();
    await act(async () => agyTile?.click());
    await act(async () => findButtonByText('Next')?.click());

    expect(container.querySelector('[data-agy-cli-settings]')).toBeNull();
    const enableButton = findButtonByText('Enable Agy CLI');
    expect(enableButton).toBeDefined();

    await act(async () => enableButton?.click());
    expect(harness.setAgy).toHaveBeenCalledWith({
      added: true,
      binaryPath: '',
      skipPermissions: false,
      takeoverTools: false,
    });

    harness.agy = { added: true, binaryPath: '', skipPermissions: false, takeoverTools: false };
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    expect(container.querySelector('[data-agy-cli-settings]')).not.toBeNull();
  });

  it('locks closing, stepping back, and method switching while an OAuth flow is running and guards errors per provider', async () => {
    const onOpenChange = vi.fn();
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={onOpenChange} />);
    });
    await flushMicrotasks();

    const openaiTile = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    await act(async () => openaiTile?.click());
    await act(async () => findButtonByText('Next')?.click());
    await flushMicrotasks();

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

    expect(container.querySelector('[data-oauth-login-step]')?.getAttribute('data-phase')).toBe(
      'running'
    );
    expect(
      (container.querySelector('button[data-step="picker"]') as HTMLButtonElement | null)?.disabled
    ).toBe(true);
    for (const tab of container.querySelectorAll('button[role="tab"]')) {
      expect((tab as HTMLButtonElement).disabled).toBe(true);
    }
    expect(findButtonByText('Done')).toBeUndefined();

    await act(async () => {
      harness.lastDialogOnOpenChange?.(false);
    });
    expect(onOpenChange).not.toHaveBeenCalled();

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
    expect(findButtonByText('Done')).toBeUndefined();

    const step1Button = container.querySelector(
      'button[data-step="picker"]'
    ) as HTMLButtonElement | null;
    expect(step1Button?.disabled).toBe(false);
    harness.flowReset.mockClear();
    await act(async () => step1Button?.click());
    expect(harness.flowReset).toHaveBeenCalledTimes(1);

    const toggleMore = container.querySelector('[data-toggle-more]') as HTMLButtonElement | null;
    await act(async () => toggleMore?.click());
    const ultraTile = container.querySelector(
      'button[data-provider-id="google-ai-ultra"]'
    ) as HTMLButtonElement | null;
    await act(async () => ultraTile?.click());
    await act(async () => findButtonByText('Next')?.click());

    expect(container.querySelector('[data-oauth-login-step]')).toBeNull();
    expect(container.textContent).toContain('Connect subscription');
    expect(findButtonByText('Done')).toBeDefined();
  });

  it('keeps onChanged stable across rerenders so oauthAccountUsage is not re-triggered', async () => {
    harness.oauthAccountUsage.mockImplementation(() => new Promise<OauthAccountUsage>(() => {}));

    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const openaiTile = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    await act(async () => openaiTile?.click());
    await act(async () => findButtonByText('Next')?.click());
    await flushMicrotasks();

    expect(harness.oauthAccountUsage).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });

    expect(harness.oauthAccountUsage).toHaveBeenCalledTimes(1);
  });

  it('keeps the user on the API Key form if listOauth resolves after entering Step 2', async () => {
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

    const openaiTile = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    expect(openaiTile).not.toBeNull();
    await act(async () => openaiTile?.click());
    await act(async () => findButtonByText('Next')?.click());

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

  it('displays load error with Retry on Step 1 and recovers when listOauth succeeds', async () => {
    harness.listOauth.mockRejectedValueOnce(new Error('IPC unavailable'));
    harness.listOauth.mockResolvedValueOnce([codexProvider]);

    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('Could not load subscription providers');
    expect(container.textContent).toContain('IPC unavailable');

    const retryButton = findButtonByText('Retry');
    expect(retryButton).toBeDefined();

    await act(async () => retryButton?.click());
    await flushMicrotasks();

    expect(container.textContent).not.toContain('Could not load subscription providers');
    expect(
      container
        .querySelector('button[data-provider-id="openai"]')
        ?.querySelector('[data-connected-indicator]')
    ).not.toBeNull();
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

    const openaiTile = container.querySelector(
      'button[data-provider-id="openai"]'
    ) as HTMLButtonElement | null;
    await act(async () => openaiTile?.click());
    await act(async () => findButtonByText('Next')?.click());
    await flushMicrotasks();

    const importButton = findButtonContaining('Import from Codex');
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

    const logoutButton = findButtonContaining('Log out');
    expect(logoutButton).toBeDefined();
    await act(async () => logoutButton?.click());
    await flushMicrotasks();

    expect(harness.oauthLogout).toHaveBeenCalledWith('openai-codex:alice');
    expect(harness.refreshOauthCredentialState).toHaveBeenCalled();
  });

  it('never submits a hidden secondary provider after collapsing Show less, and keeps search-picked secondary visible when clearing search', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const toggleMore = container.querySelector('[data-toggle-more]') as HTMLButtonElement | null;
    await act(async () => toggleMore?.click());
    const agyTile = container.querySelector(
      'button[data-provider-id="agy"]'
    ) as HTMLButtonElement | null;
    await act(async () => agyTile?.click());
    expect(agyTile?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => toggleMore?.click());
    expect(
      container.querySelector('button[data-provider-id="__custom"]')?.getAttribute('aria-pressed')
    ).toBe('true');
    await act(async () => findButtonByText('Next')?.click());
    expect(
      container.querySelector('[data-provider-api-form]')?.getAttribute('data-catalog-id')
    ).toBe('__custom');

    await act(async () => findButtonByText('Back')?.click());
    const searchInput = container.querySelector(
      'input[aria-label="Search providers..."]'
    ) as HTMLInputElement | null;
    await act(async () => {
      if (searchInput) setInputValue(searchInput, 'google-ai-ultra');
    });
    const ultraTile = container.querySelector(
      'button[data-provider-id="google-ai-ultra"]'
    ) as HTMLButtonElement | null;
    await act(async () => ultraTile?.click());
    await act(async () => {
      if (searchInput) setInputValue(searchInput, '');
    });
    const moreSection = container.querySelector('[data-more-providers]');
    expect(moreSection?.hasAttribute('hidden')).toBe(false);
    expect(
      container
        .querySelector('button[data-provider-id="google-ai-ultra"]')
        ?.getAttribute('aria-pressed')
    ).toBe('true');
  });

  it('asks before Back or the step pill throws away a half-filled API form, and leaves an untouched form without asking', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const discardText = 'Your edits to this provider have not been saved. Discard them?';
    const form = () => container.querySelector('[data-provider-api-form]');
    const keyInput = () =>
      container.querySelector('[data-form-api-key]') as HTMLInputElement | null;
    const formBack = () => container.querySelector('[data-form-cancel]') as HTMLButtonElement;
    const stepPill = () =>
      container.querySelector('button[data-step="picker"]') as HTMLButtonElement;

    await act(async () => findButtonByText('Next')?.click());
    expect(form()).not.toBeNull();
    await act(async () => formBack().click());
    expect(container.querySelector('[data-confirm-dialog]')).toBeNull();
    expect(form()).toBeNull();
    expect(findButtonByText('Next')).toBeDefined();

    await act(async () => findButtonByText('Next')?.click());
    await act(async () => {
      const input = keyInput();
      if (input) setInputValue(input, 'sk-half-typed');
    });
    expect(keyInput()?.value).toBe('sk-half-typed');

    await act(async () => formBack().click());
    expect(container.querySelector('[data-confirm-dialog]')?.textContent).toContain(discardText);
    await act(async () =>
      (container.querySelector('[data-confirm-cancel]') as HTMLButtonElement).click()
    );
    expect(container.querySelector('[data-confirm-dialog]')).toBeNull();
    expect(form()).not.toBeNull();
    expect(keyInput()?.value).toBe('sk-half-typed');

    await act(async () => stepPill().click());
    expect(container.querySelector('[data-confirm-dialog]')?.textContent).toContain(discardText);
    await act(async () =>
      (container.querySelector('[data-confirm-cancel]') as HTMLButtonElement).click()
    );
    expect(keyInput()?.value).toBe('sk-half-typed');

    await act(async () => formBack().click());
    await act(async () =>
      (container.querySelector('[data-confirm-accept]') as HTMLButtonElement).click()
    );
    await flushMicrotasks();
    expect(container.querySelector('[data-confirm-dialog]')).toBeNull();
    expect(form()).toBeNull();
    expect(findButtonByText('Next')).toBeDefined();

    await act(async () => findButtonByText('Next')?.click());
    expect(keyInput()?.value).toBe('');
    await act(async () => formBack().click());
    expect(container.querySelector('[data-confirm-dialog]')).toBeNull();
    expect(form()).toBeNull();
  });

  it('returns to the search-picked secondary provider after Back and clearing the search', async () => {
    await act(async () => {
      root.render(<ProviderSetupWizard open onOpenChange={vi.fn()} />);
    });
    await flushMicrotasks();

    const searchInput = container.querySelector(
      'input[aria-label="Search providers..."]'
    ) as HTMLInputElement | null;
    await act(async () => {
      if (searchInput) setInputValue(searchInput, 'groq');
    });
    await act(async () => findButtonByText('Next')?.click());
    expect(
      container.querySelector('[data-provider-api-form]')?.getAttribute('data-catalog-id')
    ).toBe('groq');

    await act(async () =>
      (container.querySelector('[data-form-cancel]') as HTMLButtonElement).click()
    );
    const searchAfterBack = container.querySelector(
      'input[aria-label="Search providers..."]'
    ) as HTMLInputElement | null;
    expect(searchAfterBack?.value).toBe('groq');
    await act(async () => {
      if (searchAfterBack) setInputValue(searchAfterBack, '');
    });
    expect(
      container.querySelector('button[data-provider-id="groq"]')?.getAttribute('aria-pressed')
    ).toBe('true');
    expect(container.querySelector('[data-more-providers]')?.hasAttribute('hidden')).toBe(false);

    await act(async () => findButtonByText('Next')?.click());
    expect(
      container.querySelector('[data-provider-api-form]')?.getAttribute('data-catalog-id')
    ).toBe('groq');
  });
});
