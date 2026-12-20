import type { ModelProvider, OauthProviderInfo, SubagentModelEntry } from '@shared/types';
import type { VirtualModelEntry } from '@shared/virtualModels';
import { MotionGlobalConfig } from 'framer-motion';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderApiForm } from './ProviderApiForm';
import { ProvidersSettings } from './ProvidersSettings';
import { SettingsLeaveGuardProvider } from './settingsLeaveGuard';

const apiProvider: ModelProvider = {
  id: 'openai-api',
  name: 'OpenAI Direct',
  api: 'openai-completions',
  apiKey: 'sk-openai',
  baseUrl: 'https://api.openai.com/v1',
  enabled: true,
  models: [
    { id: 'gpt-5', enabled: true },
    { id: 'gpt-4o-mini', enabled: false },
  ],
};

const oauthProvider: ModelProvider = {
  id: 'codex-1',
  name: 'ChatGPT (alice@example.test)',
  api: 'openai-completions',
  apiKey: '',
  baseUrl: '',
  enabled: true,
  oauthAccountKey: 'openai-codex',
  models: [],
};

const oauthProviderSecond: ModelProvider = {
  id: 'codex-2',
  name: 'ChatGPT (bob@example.test)',
  api: 'openai-completions',
  apiKey: '',
  baseUrl: '',
  enabled: true,
  oauthAccountKey: 'openai-codex#2',
  models: [],
};

const virtualModel: VirtualModelEntry = {
  id: 'vm-1',
  name: 'Smart Auto',
  enabled: true,
  primary: { providerId: 'openai-api', modelId: 'gpt-5' },
  fallbacks: [{ providerId: 'codex-1', modelId: 'gpt-5-codex' }],
};

const oauthInfosFixture: OauthProviderInfo[] = [
  {
    id: 'openai-codex',
    name: 'ChatGPT',
    supportsMultipleAccounts: true,
    accounts: [
      { key: 'openai-codex', providerId: 'openai-codex', email: 'alice@example.test', plan: 'pro' },
      {
        key: 'openai-codex#2',
        providerId: 'openai-codex',
        email: 'bob@example.test',
        plan: 'plus',
      },
    ],
    models: ['gpt-5-codex'],
  },
];

const harness = vi.hoisted(() => ({
  providers: [] as ModelProvider[],
  materializedProviders: [] as ModelProvider[],
  virtualModels: [] as VirtualModelEntry[],
  subagentModelsEnabled: true,
  subagentModels: [] as SubagentModelEntry[],
  agy: { added: false, binaryPath: '', skipPermissions: false },
  oauthInfos: [] as OauthProviderInfo[],
  updateProvider: vi.fn(),
  addProviders: vi.fn(),
  removeProvider: vi.fn(),
  addVirtualModel: vi.fn(),
  updateVirtualModel: vi.fn(),
  removeVirtualModel: vi.fn(),
  setAgy: vi.fn(),
  oauthLogout: vi.fn(async (_key: string) => {}),
  refreshModelCatalog: vi.fn(async () => ({ ok: true, fromCache: false })),
  addToast: vi.fn(),
  editorMounts: new Map<string, number>(),
  leaveMessage: null as string | null,
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    locale: 'en',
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
    virtualModels: harness.virtualModels,
    defaultModel: null,
    subagentModelsEnabled: harness.subagentModelsEnabled,
    subagentModels: harness.subagentModels,
    agy: harness.agy,
    updateProvider: harness.updateProvider,
    addProviders: harness.addProviders,
    removeProvider: harness.removeProvider,
    addVirtualModel: harness.addVirtualModel,
    updateVirtualModel: harness.updateVirtualModel,
    removeVirtualModel: harness.removeVirtualModel,
    setAgy: harness.setAgy,
  });
  return {
    useSettingsStore: Object.assign(
      (selector: (state: ReturnType<typeof getState>) => unknown) => selector(getState()),
      { getState }
    ),
  };
});

vi.mock('@/stores/modelDirectory/useProviders', () => ({
  useMaterializedProviders: () =>
    harness.materializedProviders.length > 0 ? harness.materializedProviders : harness.providers,
  useUsableProviders: () =>
    harness.materializedProviders.length > 0 ? harness.materializedProviders : harness.providers,
  useUsableClassifierProviders: () => [],
  useOneShotProviders: () => harness.providers,
}));

vi.mock('@/stores/oauthCredentials', () => ({
  useOauthCredentialStore: (selector: (state: unknown) => unknown) =>
    selector({
      snapshot: {
        revision: 1,
        availability: {
          status: 'ready',
          authenticatedAccountKeys: new Set(['openai-codex', 'openai-codex#2']),
        },
      },
    }),
}));

vi.mock('@/stores/agyAuth', () => ({
  useAgyAuthStore: Object.assign(
    (selector: (state: unknown) => unknown) =>
      selector({
        status: { status: 'signed-in', version: '1.6.0' },
        cachedModels: [],
        setStatus: vi.fn(),
      }),
    { setState: vi.fn() }
  ),
}));

vi.mock('@/components/oauth/OauthCredentialBootstrap', () => ({
  refreshOauthCredentialState: vi.fn(async () => {}),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: harness.addToast }));
vi.mock('@/hooks/useAccountUsage', () => ({
  useCachedAccountUsage: (key: string) => ({
    key,
    windows: [{ label: '5h', usedPercent: 25 }],
  }),
}));
vi.mock('./OauthProvidersDialog', () => ({
  AccountUsageBlock: ({ info }: { info: { key: string } }) => (
    <div data-usage-block={info.key}>Usage {info.key}</div>
  ),
}));
vi.mock('./LocalImportDialog', () => ({ LocalImportDialog: () => null }));
vi.mock('./ProviderSetupWizard', () => ({ ProviderSetupWizard: () => null }));
vi.mock('./NewSessionBadge', () => ({ NewSessionBadge: () => null }));
vi.mock('./DefaultModelPicker', () => ({
  DefaultModelPicker: () => <div data-feature-picker="default" />,
}));
vi.mock('./ImageGenerationPicker', () => ({
  ImageGenerationPicker: () => <div data-feature-picker="image" />,
}));
vi.mock('./TitleSummaryPicker', () => ({
  TitleSummaryPicker: () => <div data-feature-picker="title" />,
}));
vi.mock('./ClassifierModelPicker', () => ({
  ClassifierModelPicker: () => <div data-feature-picker="classifier" />,
}));
vi.mock('./ApprovalReviewerPicker', () => ({
  ApprovalReviewerPicker: () => <div data-feature-picker="approval" />,
}));
vi.mock('./GitCommitSettings', () => ({
  GitCommitSettings: ({ revealRowId }: { revealRowId?: string | null }) => (
    <div data-feature-picker="git-commit" data-reveal={revealRowId ?? ''} />
  ),
}));
vi.mock('./AgyCliSettings', () => ({
  AgyCliSettings: () => <div data-agy-settings="" />,
}));
vi.mock('./SubagentModelsSettings', () => ({
  SubagentModelsSettings: () => null,
  SubagentModelsInspectorPanel: () => <div data-inspector="subagents" />,
}));
vi.mock('./VirtualModelsSettings', () => ({
  VirtualModelsSettings: () => null,
  useVirtualModelSeed: () => ({
    candidates: harness.providers,
    seed: harness.providers[0]?.models[0]
      ? { providerId: harness.providers[0].id, modelId: harness.providers[0].models[0].id }
      : null,
  }),
  VirtualModelInspectorPanel: ({
    entry,
    onBack,
    onDeleted,
  }: {
    entry: VirtualModelEntry;
    onBack?: () => void;
    onDeleted?: () => void;
  }) => (
    <div data-inspector="virtual" data-virtual-id={entry.id}>
      <span>{entry.name}</span>
      <button type="button" data-virtual-back="" onClick={onBack}>
        Back to virtual models
      </button>
      <button
        type="button"
        data-virtual-delete=""
        onClick={() => {
          harness.removeVirtualModel(entry.id);
          onDeleted?.();
        }}
      >
        Delete
      </button>
    </div>
  ),
}));
vi.mock('./ProviderEditDialog', async () => {
  const React = await import('react');
  return {
    ProviderEditDialog: () => null,
    ProviderInlineEditor: ({
      provider,
      activeTab,
      headerSlot,
      onDirtyChange,
      onOpenConfig,
    }: {
      provider: ModelProvider;
      activeTab: 'models' | 'config';
      headerSlot?: ReactNode;
      onDirtyChange?: (providerId: string, dirty: boolean) => void;
      onOpenConfig?: () => void;
    }) => {
      const [draftNote, setDraftNote] = React.useState('');
      const dirty = draftNote.length > 0;
      React.useEffect(() => {
        harness.editorMounts.set(provider.id, (harness.editorMounts.get(provider.id) ?? 0) + 1);
      }, [provider.id]);
      React.useEffect(() => {
        onDirtyChange?.(provider.id, dirty);
        return () => onDirtyChange?.(provider.id, false);
      }, [provider.id, dirty, onDirtyChange]);
      return (
        <div data-inline-editor={provider.id} data-active-tab={activeTab} data-draft={draftNote}>
          {activeTab === 'models' && <div data-header-slot="">{headerSlot}</div>}
          <button type="button" data-mutate-draft="" onClick={() => setDraftNote('unsaved-edit')}>
            Mutate
          </button>
          <button type="button" data-open-config="" onClick={onOpenConfig}>
            Open config
          </button>
        </div>
      );
    },
  };
});
vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirmLabel,
    cancelLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    description?: string;
    confirmLabel: string;
    cancelLabel?: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <h2>{title}</h2>
        <p data-confirm-description="">{description}</p>
        <button type="button" data-confirm-cancel="" onClick={() => onOpenChange(false)}>
          {cancelLabel ?? 'Cancel'}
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
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));
vi.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/components/ui/switch', () => ({
  Switch: ({
    checked,
    onCheckedChange,
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked === true}
      onClick={() => onCheckedChange?.(!checked)}
    />
  ),
}));

let root: Root;
let container: HTMLElement;

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => {
    (element as HTMLElement).click();
  });
  await flush();
};

const renderPage = async (revealRowId?: string | null) => {
  await act(async () => {
    root.render(
      <SettingsLeaveGuardProvider
        value={(message) => {
          harness.leaveMessage = message;
        }}
      >
        <ProvidersSettings revealRowId={revealRowId} />
      </SettingsLeaveGuardProvider>
    );
  });
  await flush();
};

const findTab = (label: string) =>
  [...container.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent?.includes(label));

const findButton = (label: string) =>
  [...container.querySelectorAll('button')].find((btn) => btn.textContent?.includes(label));

// linkedom 不跟踪 document.activeElement，用 focus() 调用记录最后获得焦点的元素
const trackFocus = () => {
  const state = { focused: null as Element | null, calls: 0 };
  vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement) {
    state.focused = this;
    state.calls += 1;
  });
  return state;
};

beforeEach(() => {
  MotionGlobalConfig.skipAnimations = true;
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(dom.window, {
    electronAPI: {
      providers: {
        listOauth: vi.fn(async () => harness.oauthInfos),
        oauthLogout: harness.oauthLogout,
        refreshModelCatalog: harness.refreshModelCatalog,
      },
    },
  });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  harness.providers = [apiProvider, oauthProvider];
  harness.materializedProviders = [
    apiProvider,
    { ...oauthProvider, models: [{ id: 'gpt-5-codex', enabled: true }] },
  ];
  harness.virtualModels = [virtualModel];
  harness.subagentModelsEnabled = true;
  harness.subagentModels = [
    { id: 's1', providerId: 'openai-api', modelId: 'gpt-5', description: 'fast' },
  ];
  harness.agy = { added: true, binaryPath: '', skipPermissions: false };
  harness.oauthInfos = oauthInfosFixture;
  harness.updateProvider.mockReset();
  harness.addProviders.mockReset().mockImplementation((added: ModelProvider[]) => {
    harness.providers = [...harness.providers, ...added];
    return added.length;
  });
  harness.removeProvider.mockReset().mockImplementation((id: string) => {
    harness.providers = harness.providers.filter((item) => item.id !== id);
  });
  harness.addVirtualModel.mockReset().mockImplementation((entry: Omit<VirtualModelEntry, 'id'>) => {
    const created: VirtualModelEntry = { id: 'vm-new', ...entry };
    harness.virtualModels = [...harness.virtualModels, created];
    return created;
  });
  harness.updateVirtualModel.mockReset();
  harness.removeVirtualModel.mockReset().mockImplementation((id: string) => {
    harness.virtualModels = harness.virtualModels.filter((item) => item.id !== id);
  });
  harness.oauthLogout.mockReset().mockResolvedValue(undefined);
  harness.refreshModelCatalog.mockReset().mockResolvedValue({ ok: true, fromCache: false });
  harness.addToast.mockReset();
  harness.editorMounts.clear();
  harness.leaveMessage = null;

  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ProvidersSettings top 4-tab workspace and detail sub-views', () => {
  it('shows empty onboarding state when no providers exist, and still switches to Feature models tab', async () => {
    harness.providers = [];
    harness.materializedProviders = [];
    harness.virtualModels = [];
    harness.agy = { added: false, binaryPath: '', skipPermissions: false };
    harness.oauthInfos = [];

    await renderPage();
    expect(container.textContent).toContain('No providers yet');

    await click(findTab('Feature models'));
    expect(container.querySelector('[data-feature-picker="default"]')).not.toBeNull();
    expect(container.querySelector('[data-feature-picker="git-commit"]')).not.toBeNull();
  });

  it('renders single-column provider list by default, toggles switches without opening detail, and preserves unsaved edits across detail tabs', async () => {
    await renderPage();

    expect(container.querySelector('[data-inline-editor]')).toBeNull();
    expect(container.querySelector('[data-settings-row="providers.codex-1"]')).not.toBeNull();
    expect(container.querySelector('[data-settings-row="providers.openai-api"]')).not.toBeNull();
    expect(container.querySelector('[data-usage-block="openai-codex"]')).not.toBeNull();

    const apiRowSwitch = container.querySelector(
      '[data-settings-row="providers.openai-api"] [role="switch"]'
    );
    await click(apiRowSwitch);
    expect(harness.updateProvider).toHaveBeenCalledWith('openai-api', { enabled: false });
    expect(container.querySelector('[data-inline-editor]')).toBeNull();

    await click(container.querySelector('[data-provider-open="codex-1"]'));
    const editor = container.querySelector('[data-inline-editor="codex-1"]');
    expect(editor).not.toBeNull();
    expect(editor?.getAttribute('data-active-tab')).toBe('models');
    expect(container.querySelector('[data-usage-block="openai-codex"]')).not.toBeNull();

    await click(container.querySelector('[data-mutate-draft]'));
    expect(
      container.querySelector('[data-inline-editor="codex-1"]')?.getAttribute('data-draft')
    ).toBe('unsaved-edit');
    expect(harness.leaveMessage).toBe(
      'Your edits to this provider have not been saved. Discard them?'
    );

    await click(findTab('Subscription & proxy'));
    expect(
      container.querySelector('[data-inline-editor="codex-1"]')?.getAttribute('data-active-tab')
    ).toBe('config');
    expect(
      container.querySelector('[data-inline-editor="codex-1"]')?.getAttribute('data-draft')
    ).toBe('unsaved-edit');
    expect(harness.editorMounts.get('codex-1')).toBe(1);

    const backBtn = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Back to providers')
    );
    await click(backBtn);
    expect(container.querySelector('[data-confirm-dialog]')?.textContent).toContain(
      'Your edits to this provider have not been saved. Discard them?'
    );
    await click(container.querySelector('[data-confirm-cancel]'));
    expect(container.querySelector('[data-inline-editor="codex-1"]')).not.toBeNull();

    await click(backBtn);
    await click(container.querySelector('[data-confirm-accept]'));
    expect(container.querySelector('[data-inline-editor]')).toBeNull();
    expect(harness.leaveMessage).toBeNull();

    await click(container.querySelector('[data-provider-open="openai-api"]'));
    expect(container.querySelector('[data-inline-editor="openai-api"]')).not.toBeNull();
    const tabs = [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
    expect(tabs[0]).toContain('Models');
    expect(tabs[0]).toContain('1/2');
    expect(tabs[1]).toBe('Connection & auth');
  });

  it('switches across all 4 top tabs and opens Virtual model and Agy CLI detail sub-views', async () => {
    await renderPage();

    expect(findTab('Providers')?.textContent).toContain('3');
    expect(findTab('Virtual models')?.textContent).toContain('1');
    expect(findTab('Subagent model pool')?.textContent).toContain('1');

    await click(findTab('Feature models'));
    expect(container.querySelector('[data-feature-picker="default"]')).not.toBeNull();

    await click(findTab('Subagent model pool'));
    expect(container.querySelector('[data-inspector="subagents"]')).not.toBeNull();

    await click(findTab('Virtual models'));
    expect(container.querySelector('[data-virtual-row="vm-1"]')).not.toBeNull();
    await click(container.querySelector('[data-virtual-open="vm-1"]'));
    expect(
      container.querySelector('[data-inspector="virtual"]')?.getAttribute('data-virtual-id')
    ).toBe('vm-1');

    await click(container.querySelector('[data-virtual-back]'));
    expect(container.querySelector('[data-virtual-row="vm-1"]')).not.toBeNull();

    await click(findTab('Providers'));
    await click(container.querySelector('[data-settings-row="providers.agy-cli"]'));
    expect(container.querySelector('[data-agy-settings]')).not.toBeNull();

    const backToProviders = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Back to providers')
    );
    await click(backToProviders);
    expect(container.querySelector('[data-settings-row="providers.openai-api"]')).not.toBeNull();
  });

  it('filters providers list with All, Subscription, and API pills', async () => {
    await renderPage();
    const pill = (label: string) =>
      [...container.querySelectorAll('nav button')].find((btn) =>
        btn.textContent?.startsWith(label)
      );

    expect(pill('All')?.textContent).toContain('3');
    expect(pill('Subscription')?.textContent).toContain('1');
    expect(pill('API')?.textContent).toContain('1');

    await click(pill('API'));
    expect(container.querySelector('[data-settings-row="providers.openai-api"]')).not.toBeNull();
    expect(container.querySelector('[data-settings-row="providers.codex-1"]')).toBeNull();
    expect(container.querySelector('[data-settings-row="providers.agy-cli"]')).toBeNull();

    await click(pill('Subscription'));
    expect(container.querySelector('[data-settings-row="providers.codex-1"]')).not.toBeNull();
    expect(container.querySelector('[data-settings-row="providers.openai-api"]')).toBeNull();
  });

  it('creates a virtual model from the Virtual models tab, opens its detail, and returns to list on delete', async () => {
    await renderPage();
    await click(findTab('Virtual models'));
    const newBtn = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('New virtual model')
    );
    await click(newBtn);
    expect(harness.addVirtualModel).toHaveBeenCalledTimes(1);

    await renderPage();
    expect(
      container.querySelector('[data-inspector="virtual"]')?.getAttribute('data-virtual-id')
    ).toBe('vm-new');

    await click(container.querySelector('[data-virtual-delete]'));
    await renderPage();
    expect(container.querySelector('[data-inspector="virtual"]')).toBeNull();
    expect(container.querySelector('[data-virtual-row="vm-1"]')).not.toBeNull();
  });

  it('creates a ChatGPT account pool from the inline banner and opens it on Pool members tab', async () => {
    harness.providers = [oauthProvider, oauthProviderSecond];
    harness.materializedProviders = harness.providers;
    await renderPage();

    const poolRow = container.querySelector(
      '[data-settings-row="providers.create-chatgpt-account-pool"]'
    );
    expect(poolRow).not.toBeNull();
    await click(poolRow?.querySelector('button'));
    expect(harness.addProviders).toHaveBeenCalledTimes(1);
    const createdPool = harness.providers.find((item) => Boolean(item.oauthAccountPool));
    expect(createdPool).toBeDefined();

    await renderPage();
    const editor = container.querySelector(`[data-inline-editor="${createdPool?.id}"]`);
    expect(editor).not.toBeNull();
    expect(editor?.getAttribute('data-active-tab')).toBe('config');
    const tabs = [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
    expect(tabs[1]).toBe('Pool members');
  });

  it('keeps OAuth provider on sign-out error and supports Delete anyway escape hatch', async () => {
    harness.oauthLogout.mockRejectedValueOnce(new Error('Disk busy'));
    await renderPage();

    await click(container.querySelector('[data-provider-open="codex-1"]'));
    const removeBtn = container.querySelector('button[aria-label="Remove"]');
    await click(removeBtn);
    expect(harness.removeProvider).not.toHaveBeenCalled();

    await click(container.querySelector('[data-confirm-accept]'));
    expect(harness.oauthLogout).toHaveBeenCalledWith('openai-codex');
    expect(harness.removeProvider).not.toHaveBeenCalled();

    const alert = container.querySelector(
      '[data-settings-row="providers.sign-out-failed-message"]'
    );
    expect(alert?.textContent).toContain('Sign-out failed: Disk busy');

    const deleteAnyway = [...(alert?.querySelectorAll('button') ?? [])].find((btn) =>
      btn.textContent?.includes('Delete anyway')
    );
    await click(deleteAnyway);
    expect(harness.removeProvider).toHaveBeenCalledWith('codex-1');
  });

  it('routes revealRowId deep links to the right tab and detail sub-view', async () => {
    await renderPage('providers.proxy');
    const initialEditor = container.querySelector('[data-inline-editor="openai-api"]');
    expect(initialEditor).not.toBeNull();
    expect(initialEditor?.getAttribute('data-active-tab')).toBe('config');

    await renderPage('providers.request-headers');
    expect(
      container.querySelector('[data-inline-editor="openai-api"]')?.getAttribute('data-active-tab')
    ).toBe('config');

    await renderPage('providers.gitCommit');
    expect(container.querySelector('[data-feature-picker="git-commit"]')).not.toBeNull();

    await renderPage('providers.let-the-agent-pick-subagent-models');
    expect(container.querySelector('[data-inspector="subagents"]')).not.toBeNull();

    await renderPage('providers.primary-model');
    expect(
      container.querySelector('[data-inspector="virtual"]')?.getAttribute('data-virtual-id')
    ).toBe('vm-1');

    await renderPage('providers.agy-binary-path');
    expect(container.querySelector('[data-agy-settings]')).not.toBeNull();

    await renderPage('providers.openai-api');
    expect(container.querySelector('[data-inline-editor="openai-api"]')).not.toBeNull();
  });

  it('keeps the Virtual models search target on screen before any virtual model exists', async () => {
    harness.virtualModels = [];
    await renderPage('providers.virtual-models');
    expect(
      container.querySelector('[data-settings-row="providers.virtual-models"]')
    ).not.toBeNull();
  });

  it('does not swallow revealRowId before providers finish hydrating', async () => {
    harness.providers = [];
    harness.materializedProviders = [];
    harness.virtualModels = [];
    harness.agy = { added: false, binaryPath: '', skipPermissions: false };

    await renderPage('providers.proxy');
    expect(container.textContent).toContain('No providers yet');

    harness.providers = [oauthProvider, apiProvider];
    harness.materializedProviders = [oauthProvider, apiProvider];
    await renderPage('providers.proxy');
    const hydratedEditor = container.querySelector('[data-inline-editor="codex-1"]');
    expect(hydratedEditor).not.toBeNull();
    expect(hydratedEditor?.getAttribute('data-active-tab')).toBe('config');
  });

  it('does not pull the user back to Virtual models after a field reveal with no virtual models', async () => {
    harness.virtualModels = [];
    await renderPage('providers.primary-model');
    expect(findTab('Virtual models')?.getAttribute('aria-selected')).toBe('true');

    await click(findTab('Providers'));
    await click(
      container.querySelector('[data-settings-row="providers.openai-api"] [role="switch"]')
    );
    expect(harness.updateProvider).toHaveBeenCalledWith('openai-api', { enabled: false });
    harness.providers = harness.providers.map((item) =>
      item.id === 'openai-api' ? { ...item, enabled: false } : item
    );
    await renderPage('providers.primary-model');
    expect(findTab('Providers')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-settings-row="providers.openai-api"]')).not.toBeNull();

    harness.virtualModels = [virtualModel];
    await renderPage('providers.primary-model');
    expect(findTab('Providers')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-inspector="virtual"]')).toBeNull();
  });

  it('lets the user edit a provider after a Virtual models field reveal without a discard prompt', async () => {
    harness.virtualModels = [];
    await renderPage('providers.primary-model');

    await click(findTab('Providers'));
    await click(container.querySelector('[data-provider-open="openai-api"]'));
    await click(container.querySelector('[data-mutate-draft]'));

    expect(container.querySelector('[data-confirm-dialog]')).toBeNull();
    expect(
      container.querySelector('[data-inline-editor="openai-api"]')?.getAttribute('data-draft')
    ).toBe('unsaved-edit');
  });

  it('opens the first virtual model once it hydrates while the user is still on the Virtual models list', async () => {
    harness.virtualModels = [];
    await renderPage('providers.primary-model');
    expect(findTab('Virtual models')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-inspector="virtual"]')).toBeNull();

    harness.virtualModels = [virtualModel];
    await renderPage('providers.primary-model');
    expect(
      container.querySelector('[data-inspector="virtual"]')?.getAttribute('data-virtual-id')
    ).toBe('vm-1');

    await click(container.querySelector('[data-virtual-back]'));
    harness.virtualModels = [{ ...virtualModel, name: 'Renamed' }];
    await renderPage('providers.primary-model');
    expect(container.querySelector('[data-inspector="virtual"]')).toBeNull();
    expect(container.querySelector('[data-virtual-row="vm-1"]')).not.toBeNull();
  });

  it('moves focus to the detail Back button on open and back to the row that opened it', async () => {
    const focus = trackFocus();
    await renderPage();

    await click(container.querySelector('[data-provider-open="codex-1"]'));
    expect(focus.focused).toBe(findButton('Back to providers'));
    await click(findButton('Back to providers'));
    expect(focus.focused).toBe(container.querySelector('[data-provider-open="codex-1"]'));

    await click(container.querySelector('[data-settings-row="providers.agy-cli"]'));
    expect(focus.focused).toBe(findButton('Back to providers'));
    await click(findButton('Back to providers'));
    expect(focus.focused).toBe(container.querySelector('[data-settings-row="providers.agy-cli"]'));

    await click(findTab('Virtual models'));
    await click(container.querySelector('[data-virtual-open="vm-1"]'));
    expect(focus.focused).toBe(container.querySelector('[data-virtual-back]'));
    await click(container.querySelector('[data-virtual-back]'));
    expect(focus.focused).toBe(container.querySelector('[data-virtual-open="vm-1"]'));
  });

  it('does not move focus when a deep link opens a detail on mount', async () => {
    const focus = trackFocus();
    await renderPage('providers.proxy');
    expect(container.querySelector('[data-inline-editor="openai-api"]')).not.toBeNull();
    expect(focus.calls).toBe(0);
  });
});

describe('ProviderApiForm inline layout contract', () => {
  it('switches between models and config sections without losing unsaved edits, tracks dirty state, and surfaces hidden config errors', async () => {
    const onSave = vi.fn();
    const onCancel = vi.fn();
    const onDirtyChange = vi.fn();
    const onOpenConfig = vi.fn();
    const renderForm = async (
      activeSection: 'models' | 'config',
      override?: Partial<ModelProvider>
    ) => {
      await act(async () => {
        root.render(
          <ProviderApiForm
            initialValue={{
              name: override?.name ?? apiProvider.name,
              api: apiProvider.api,
              apiKey: apiProvider.apiKey,
              baseUrl: apiProvider.baseUrl,
              models: apiProvider.models,
            }}
            oauth={false}
            layout="inline"
            activeSection={activeSection}
            headerSlot={<div data-inline-header-slot="">Quota Slot</div>}
            cancelLabel="Reset draft"
            onDirtyChange={onDirtyChange}
            onOpenConfig={onOpenConfig}
            onCancel={onCancel}
            onSave={onSave}
          />
        );
      });
      await flush();
    };

    await renderForm('models');
    expect(container.querySelector('[data-inline-header-slot]')).not.toBeNull();
    expect(container.textContent).toContain('gpt-5');
    expect(container.textContent).not.toContain('Base URL');
    expect(container.innerHTML).not.toContain('max-h-72');
    expect(container.innerHTML).toContain('max-w-[920px]');
    expect(container.textContent).toContain('Reset draft');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    const modelSwitches = [...container.querySelectorAll('button[role="switch"]')];
    expect(modelSwitches).toHaveLength(2);
    expect(modelSwitches[1]?.getAttribute('aria-checked')).toBe('false');
    await click(modelSwitches[1]);
    expect(modelSwitches[1]?.getAttribute('aria-checked')).toBe('true');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    await renderForm('config');
    expect(container.querySelector('[data-inline-header-slot]')).toBeNull();
    expect(container.textContent).toContain('Base URL');
    const proxyMode = container.querySelector('[data-slot="provider-proxy-mode"]');
    expect(proxyMode).not.toBeNull();
    expect(
      container.querySelector('[data-settings-row="providers.request-headers"]')
    ).not.toBeNull();

    const customRadio = [...(proxyMode?.querySelectorAll('button[role="radio"]') ?? [])].find(
      (btn) => btn.textContent?.includes('Custom proxy')
    );
    await click(customRadio);

    await renderForm('models');
    const hiddenError = container.querySelector('[data-slot="provider-hidden-config-error"]');
    expect(hiddenError).not.toBeNull();
    expect(hiddenError?.textContent).toContain('Fix errors in configuration before saving');
    await click(hiddenError);
    expect(onOpenConfig).toHaveBeenCalledTimes(1);

    await renderForm('config');
    const directRadio = [...container.querySelectorAll('button[role="radio"]')].find((btn) =>
      btn.textContent?.includes('No proxy (direct)')
    );
    await click(directRadio);

    await renderForm('models');
    expect(container.querySelector('[data-slot="provider-hidden-config-error"]')).toBeNull();
    expect(
      [...container.querySelectorAll('button[role="switch"]')][1]?.getAttribute('aria-checked')
    ).toBe('true');
    const saveBtn = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Save'
    );
    await click(saveBtn);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      proxy: { mode: 'none' },
      models: [
        expect.objectContaining({ id: 'gpt-5', enabled: true }),
        expect.objectContaining({ id: 'gpt-4o-mini', enabled: true }),
      ],
    });
  });
});
