import type { PresetImportDraft } from '@shared/presetImport';
import type { InstructionEntry, McpServerEntry, Preset, SkillEntry } from '@shared/types';
import { parseHTML } from 'linkedom';
import { act, type ChangeEvent, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginPresetOption } from '@/plugins/usePluginPresets';

const harness = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, string | number>) =>
    key.replace(/\{\{(\w+)\}\}/g, (match, token: string) =>
      params?.[token] === undefined ? match : String(params[token])
    ),
  readSystemPrompt: vi.fn(
    async (
      _id?: string
    ): Promise<{ ok: true; content: string } | { ok: false; error: string }> => ({
      ok: true as const,
      content: 'builtin role prompt',
    })
  ),
  writeSystemPrompt: vi.fn(
    async (
      _id: string,
      _content: string
    ): Promise<{ ok: true } | { ok: false; error?: string }> => ({
      ok: true as const,
    })
  ),
  fetchImport: vi.fn(
    async (
      _url: string
    ): Promise<{ ok: true; draft: PresetImportDraft } | { ok: false; error: string }> => ({
      ok: false as const,
      error: 'Network error',
    })
  ),
  readInstruction: vi.fn(async (_id: string, _local: boolean, _sourcePath?: string) => ({
    ok: true as const,
    content: '# Project rules\nAlways write tests.',
  })),
  presets: [] as Preset[],
  skills: [] as SkillEntry[],
  mcpServers: [] as McpServerEntry[],
  instructions: [] as InstructionEntry[],
  pluginPresets: [] as PluginPresetOption[],
  defaultPresetId: 'default',
  addPreset: vi.fn((payload: Omit<Preset, 'id'>): Preset => {
    const created: Preset = { ...payload, id: 'created-preset-id' };
    harness.presets = [...harness.presets, created];
    return created;
  }),
  updatePreset: vi.fn((id: string, updates: Partial<Preset>) => {
    harness.presets = harness.presets.map((p) => (p.id === id ? { ...p, ...updates } : p));
  }),
  removePreset: vi.fn(),
  setDefaultPresetId: vi.fn((id: string) => {
    harness.defaultPresetId = id;
  }),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: harness.t }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: unknown) => unknown) =>
    select({
      presets: harness.presets,
      skills: harness.skills,
      mcpServers: harness.mcpServers,
      instructions: harness.instructions,
      defaultPresetId: harness.defaultPresetId,
      addPreset: harness.addPreset,
      updatePreset: harness.updatePreset,
      removePreset: harness.removePreset,
      setDefaultPresetId: harness.setDefaultPresetId,
    }),
}));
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
vi.mock('@/plugins/usePluginPresets', () => ({
  useEnabledPluginPresets: () => harness.pluginPresets,
}));
vi.mock('@/hooks/useScrollChain', () => ({ useScrollChain: () => ({ current: null }) }));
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
vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      disabled={disabled}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  ),
}));
vi.mock('@/components/ui/switch', () => ({
  Switch: ({
    checked,
    disabled,
    onCheckedChange,
    'aria-label': ariaLabel,
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    'aria-label'?: string;
  }) => (
    <button
      type="button"
      role="switch"
      aria-label={ariaLabel}
      aria-checked={Boolean(checked)}
      disabled={disabled}
      onClick={() => onCheckedChange?.(!checked)}
    />
  ),
}));
vi.mock('@/components/ui/collapsible', () => ({
  Collapsible: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CollapsibleTrigger: ({ children, ...props }: ComponentProps<'button'>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  CollapsibleContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div data-dialog="open">{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogPanel: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/ui/input', () => ({
  Input: ({
    size: _size,
    unstyled: _unstyled,
    onChange,
    ...props
  }: Omit<ComponentProps<'input'>, 'size'> & { size?: string; unstyled?: boolean }) => (
    <input
      {...props}
      onChange={onChange}
      onInput={(event) =>
        onChange?.({ ...event, target: event.currentTarget } as ChangeEvent<HTMLInputElement>)
      }
    />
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
vi.mock('@/components/ui/textarea', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/textarea')>();
  return {
    ...actual,
    Textarea: ({ onChange, onInput, ...props }: ComponentProps<typeof actual.Textarea>) => (
      <actual.Textarea
        {...props}
        onChange={onChange}
        onInput={(event) => {
          onInput?.(event);
          onChange?.({
            ...event,
            target: event.currentTarget,
          } as ChangeEvent<HTMLTextAreaElement>);
        }}
      />
    ),
  };
});
vi.mock('@/components/ui/spinner', () => ({
  Spinner: () => <span data-spinner="" />,
}));
vi.mock('./kit', () => ({
  SettingsPage: ({ children, actions }: { children?: ReactNode; actions?: ReactNode }) => (
    <div>
      {actions}
      {children}
    </div>
  ),
  SettingsSection: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
  SettingsButton: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
  SettingsSearch: ({
    value,
    onValueChange,
    placeholder,
  }: {
    value: string;
    onValueChange: (next: string) => void;
    placeholder: string;
  }) => (
    <input
      aria-label={placeholder}
      placeholder={placeholder}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
      onInput={(event) => onValueChange(event.currentTarget.value)}
    />
  ),
  SettingsEmptyState: ({ title, actions }: { title?: ReactNode; actions?: ReactNode }) => (
    <div data-empty-state="">
      <p>{title}</p>
      {actions}
    </div>
  ),
}));
vi.mock('./ListFilterBar', () => ({
  ListFilterBar: () => null,
  matchesFilter: (query: string, parts: Array<string | undefined>) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return parts.some((part) => part?.toLowerCase().includes(q));
  },
}));
vi.mock('./NewSessionBadge', () => ({ NewSessionBadge: () => null }));

import { PresetEditDialog, PresetsSettings } from './PresetsSettings';

let root: Root;
let container: HTMLElement;

const FULL_ADVANCED_DRAFT: PresetImportDraft = {
  name: 'Custom preset',
  role: 'Role text',
  tail: 'Tail text',
  boost: 'Boost text',
  refusalRetry: true,
  refusalRetryPrompt: 'Retry text',
  suggestedSkills: [],
  suggestedMcp: [],
};

function classTokens(element: Element): string[] {
  return (element.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  input.value = value;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === text
  );
}

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement);
  vi.stubGlobal('HTMLTextAreaElement', dom.window.HTMLTextAreaElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('Event', dom.window.Event);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, {
    electronAPI: {
      presets: {
        readSystemPrompt: harness.readSystemPrompt,
        writeSystemPrompt: harness.writeSystemPrompt,
        fetchImport: harness.fetchImport,
      },
      instructions: {
        read: harness.readInstruction,
      },
    },
  });
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent: vi.fn(), detachEvent: vi.fn() });
  Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, 'defaultValue', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return this.textContent ?? '';
    },
    set(this: HTMLTextAreaElement, value: string) {
      this.textContent = value;
    },
  });
  vi.clearAllMocks();
  harness.presets = [];
  harness.skills = [];
  harness.mcpServers = [];
  harness.instructions = [];
  harness.pluginPresets = [];
  harness.defaultPresetId = 'default';
  harness.readSystemPrompt.mockImplementation(async () => ({
    ok: true as const,
    content: 'builtin role prompt',
  }));
  harness.writeSystemPrompt.mockImplementation(async () => ({ ok: true as const }));
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('PresetsSettings 高级面板提示词框缩放布局', () => {
  it('高级面板的 4 个提示词框由内层 textarea 控制高度与纵向缩放，外层边框容器不锁死高度', async () => {
    await act(async () =>
      root.render(<PresetEditDialog preset={null} draft={FULL_ADVANCED_DRAFT} onClose={vi.fn()} />)
    );

    const controls = [...container.querySelectorAll('[data-slot="textarea-control"]')];
    expect(controls).toHaveLength(4);

    const labels = controls.map((control) =>
      control.querySelector('textarea[data-slot="textarea"]')?.getAttribute('aria-label')
    );
    expect(labels).toEqual(['Role description', 'Tail', 'Boost', 'Refusal retry prompt']);

    for (const control of controls) {
      const tokens = classTokens(control);
      expect(tokens.some((token) => /^h-/.test(token))).toBe(false);
      expect(tokens.some((token) => /^resize(?:$|-)/.test(token))).toBe(false);
      expect(tokens).toContain('[&_textarea]:h-32');
      expect(tokens).toContain('[&_textarea]:field-sizing-fixed');
      expect(tokens).toContain('[&_textarea]:resize-y');
      expect(tokens).toContain('[&_textarea]:overflow-auto');
    }
  });

  it('内置全局预设在右侧原位展示只读默认角色描述，无弹窗且不锁死外层边框容器高度', async () => {
    await act(async () => root.render(<PresetsSettings />));

    expect(container.querySelector('[data-dialog="open"]')).toBeNull();
    const control = container.querySelector('[data-slot="textarea-control"]');
    expect(control).not.toBeNull();
    const tokens = classTokens(control!);
    expect(tokens.some((token) => /^h-/.test(token))).toBe(false);
    expect(tokens).toContain('[&_textarea]:h-32');
    expect(tokens).toContain('[&_textarea]:field-sizing-fixed');
    expect(tokens).toContain('[&_textarea]:resize-y');
    expect(tokens).toContain('[&_textarea]:overflow-auto');

    const textarea = control!.querySelector<HTMLTextAreaElement>('textarea[data-slot="textarea"]');
    expect(textarea?.hasAttribute('readOnly') || textarea?.readOnly).toBe(true);
    expect(textarea?.value).toBe('builtin role prompt');
  });
});

describe('PresetsSettings 删除预设需二次确认', () => {
  const preset = (id: string, name: string): Preset => ({
    id,
    name,
    skillIds: [],
    mcpServerIds: [],
  });

  const masterPresetIds = () =>
    [...container.querySelectorAll<HTMLButtonElement>('button[data-preset-id]')].map((node) =>
      node.getAttribute('data-preset-id')
    );
  const selectPreset = async (id: string) => {
    const row = container.querySelector<HTMLButtonElement>(`button[data-preset-id="${id}"]`);
    expect(row).not.toBeNull();
    await act(async () => row!.click());
  };
  const deleteButton = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Delete"]');
  const confirmDialog = () => container.querySelector('[data-confirm-dialog]');

  beforeEach(async () => {
    harness.presets = [preset('alpha', 'Alpha'), preset('beta', 'Beta')];
    await act(async () => root.render(<PresetsSettings />));
  });

  it('点删除先弹确认框，写明被点中预设的名字与不可恢复，按钮是「删除」/「取消」，此时还没删', async () => {
    await selectPreset('beta');
    expect(confirmDialog()).toBeNull();
    await act(async () => deleteButton()!.click());

    expect(harness.removePreset).not.toHaveBeenCalled();
    const dialog = confirmDialog();
    expect(dialog?.querySelector('h2')?.textContent).toBe('Delete preset?');
    expect(dialog?.querySelector('[data-confirm-description]')?.textContent).toBe(
      'This permanently deletes the "Beta" preset. This cannot be undone.'
    );
    expect(dialog?.querySelector('[data-confirm-accept]')?.textContent).toBe('Delete');
    expect(dialog?.querySelector('[data-confirm-cancel]')?.textContent).toBe('Cancel');
  });

  it('取消后不删除，预设仍在列表里，确认框关闭', async () => {
    await selectPreset('alpha');
    await act(async () => deleteButton()!.click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-cancel]')!.click()
    );

    expect(harness.removePreset).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    expect(masterPresetIds()).toEqual(['default', 'alpha', 'beta']);
  });

  it('确认后才删除，且删的是被点中的那个预设而不是第一个', async () => {
    await selectPreset('beta');
    await act(async () => deleteButton()!.click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-accept]')!.click()
    );

    expect(harness.removePreset).toHaveBeenCalledTimes(1);
    expect(harness.removePreset).toHaveBeenCalledWith('beta');
    expect(confirmDialog()).toBeNull();
  });
});

describe('PresetsSettings 分栏主从工作区行为', () => {
  it('列表行在预设名后标出叠加的插件预设，没有叠加时不标', async () => {
    harness.pluginPresets = [
      {
        id: 'plugin:enso.pstack:poteto',
        name: 'poteto',
        pluginName: 'pstack',
        skills: 1,
        mcpServers: 0,
        instruction: false,
      },
      {
        id: 'plugin:enso.swarm:swarm',
        name: 'swarm',
        pluginName: 'Swarm',
        skills: 1,
        mcpServers: 0,
        instruction: false,
      },
    ];
    harness.presets = [
      {
        id: 'stacked',
        name: 'J',
        skillIds: [],
        mcpServerIds: [],
        pluginPresetIds: [
          'plugin:enso.pstack:poteto',
          'plugin:enso.swarm:swarm',
          'plugin:gone.plugin:old',
        ],
      },
      { id: 'plain', name: 'Plain', skillIds: [], mcpServerIds: [] },
    ];

    await act(async () => root.render(<PresetsSettings />));

    const rowText = (id: string) =>
      container.querySelector(`button[data-preset-id="${id}"]`)?.textContent ?? '';
    expect(rowText('stacked')).toContain('+ poteto');
    expect(rowText('stacked')).toContain('+ swarm');
    expect(rowText('stacked')).toContain('+ Unavailable plugin preset');
    expect(rowText('plain')).not.toContain('+ ');
  });

  it('按 Built-in / Custom / Plugin 分组展示，可搜索筛选并清空筛选，点击插件预设原位展示只读详情', async () => {
    harness.presets = [{ id: 'c1', name: 'Architect', skillIds: ['s1'], mcpServerIds: [] }];
    harness.pluginPresets = [
      {
        id: 'plugin:sec:audit',
        name: 'Security Audit',
        pluginName: 'ShieldKit',
        skills: 3,
        mcpServers: 2,
        instruction: true,
        model: { providerId: 'openai', modelId: 'gpt-5' },
      },
    ];

    await act(async () => root.render(<PresetsSettings />));

    const ids = [...container.querySelectorAll<HTMLButtonElement>('button[data-preset-id]')].map(
      (btn) => btn.getAttribute('data-preset-id')
    );
    expect(ids).toEqual(['default', 'c1', 'plugin:sec:audit']);

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[data-preset-id="plugin:sec:audit"]')!
        .click()
    );
    expect(container.querySelector('[data-dialog="open"]')).toBeNull();
    expect(container.textContent).toContain('Security Audit');
    expect(container.textContent).toContain('Bundled by ShieldKit');
    expect(container.textContent).toContain('openai / gpt-5');

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Filter presets..."]'
    );
    expect(searchInput).not.toBeNull();
    await act(async () => setInputValue(searchInput!, 'no-such-preset'));
    expect(container.querySelectorAll('button[data-preset-id]')).toHaveLength(0);
    expect(container.textContent).toContain('No results');

    const clearBtn = findButtonByText('Clear filter');
    expect(clearBtn).toBeDefined();
    await act(async () => clearBtn!.click());
    expect(container.querySelectorAll('button[data-preset-id]')).toHaveLength(3);
  });

  it('原位编辑自定义预设：选指令实时预览、编辑提示词跳过未改项、保存写入新提示词并保留叠加插件预设', async () => {
    harness.skills = [
      {
        id: 'sk-1',
        name: 'TDD Helper',
        description: 'Write tests first',
        path: '/skills/tdd',
        source: 'Local',
        enabled: true,
      },
    ];
    harness.mcpServers = [
      {
        id: 'mcp-1',
        name: 'GitHub',
        transport: 'stdio',
        command: 'npx',
        args: ['mcp-github'],
        source: 'Claude',
        enabled: true,
      },
    ];
    harness.instructions = [
      {
        id: 'ins-1',
        name: 'AGENTS.md',
        source: 'Workspace',
        sourcePath: '/repo/AGENTS.md',
        local: false,
        bytes: 120,
        enabled: true,
      },
    ];
    harness.pluginPresets = [
      {
        id: 'plugin:kit:extra',
        name: 'Extra Kit',
        pluginName: 'KitPlugin',
        skills: 1,
        mcpServers: 0,
        instruction: false,
      },
    ];
    harness.presets = [
      {
        id: 'custom-1',
        name: 'Reviewer',
        skillIds: [],
        mcpServerIds: [],
        systemPromptId: 'role-existing-id',
        systemPromptTailId: 'tail-existing-id',
      },
    ];
    harness.readSystemPrompt.mockImplementation(async (id?: string) => {
      if (id === 'role-existing-id') return { ok: true as const, content: 'Existing role' };
      if (id === 'tail-existing-id') return { ok: true as const, content: 'Existing tail' };
      return { ok: true as const, content: 'builtin role prompt' };
    });

    await act(async () => root.render(<PresetsSettings />));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[data-preset-id="custom-1"]')!.click()
    );

    expect(container.querySelector('[data-dialog="open"]')).toBeNull();

    const saveBtnBefore = findButtonByText('Save changes');
    expect(saveBtnBefore?.disabled).toBe(true);
    expect(findButtonByText('Discard')).toBeUndefined();

    const instructionRadio = [
      ...container.querySelectorAll<HTMLButtonElement>('button[role="radio"]'),
    ].find((btn) => btn.textContent?.includes('AGENTS.md'));
    expect(instructionRadio).toBeDefined();
    await act(async () => instructionRadio!.click());
    expect(harness.readInstruction).toHaveBeenCalledWith('ins-1', false, '/repo/AGENTS.md');
    expect(container.textContent).toContain('# Project rules');

    const promptTab = [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(
      (btn) => btn.textContent?.includes('Prompt orchestration')
    );
    expect(promptTab).toBeDefined();
    await act(async () => promptTab!.click());

    const tailTextarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Tail"]'
    );
    expect(tailTextarea).not.toBeNull();
    expect(tailTextarea!.value).toBe('Existing tail');
    await act(async () => setInputValue(tailTextarea!, 'Updated tail'));

    const overlayTab = [
      ...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ].find((btn) => btn.textContent?.includes('Plugin overlays'));
    expect(overlayTab).toBeDefined();
    await act(async () => overlayTab!.click());
    const overlayCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(overlayCheckbox).not.toBeNull();
    await act(async () => overlayCheckbox!.click());

    const saveBtn = findButtonByText('Save changes');
    expect(saveBtn?.disabled).toBe(false);
    await act(async () => saveBtn!.click());

    expect(harness.writeSystemPrompt).toHaveBeenCalledTimes(1);
    expect(harness.writeSystemPrompt).toHaveBeenCalledWith(expect.any(String), 'Updated tail');
    expect(harness.updatePreset).toHaveBeenCalledTimes(1);
    expect(harness.updatePreset).toHaveBeenCalledWith(
      'custom-1',
      expect.objectContaining({
        name: 'Reviewer',
        instructionId: 'ins-1',
        systemPromptId: 'role-existing-id',
        systemPromptTailId: expect.any(String),
        pluginPresetIds: ['plugin:kit:extra'],
        pluginPresetId: 'plugin:kit:extra',
      })
    );
  });

  it('从 URL 导入预设进入原位新建视图，展示导入提示并在保存后创建预设；导入失败显示行内错误条', async () => {
    harness.fetchImport.mockResolvedValueOnce({ ok: false, error: 'Invalid preset JSON' });
    await act(async () => root.render(<PresetsSettings />));

    const urlInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="https://example.com/preset.json"]'
    );
    expect(urlInput).not.toBeNull();
    await act(async () => setInputValue(urlInput!, 'https://example.com/bad.json'));
    await act(async () => findButtonByText('Import URL')!.click());

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Invalid preset JSON');

    harness.fetchImport.mockResolvedValueOnce({
      ok: true,
      draft: {
        name: 'Imported Preset',
        role: 'Imported role text',
        tail: '',
        boost: '',
        refusalRetry: false,
        refusalRetryPrompt: '',
        suggestedSkills: ['code-review'],
        suggestedMcp: ['github'],
      },
    });
    await act(async () => setInputValue(urlInput!, 'https://example.com/good.json'));
    await act(async () => findButtonByText('Import URL')!.click());

    expect(container.querySelector('[data-dialog="open"]')).toBeNull();
    expect(container.textContent).toContain('Import hints (not selected): code-review / github');

    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="Name"]');
    expect(nameInput?.value).toBe('Imported Preset');

    const saveBtn = findButtonByText('Save');
    expect(saveBtn?.disabled).toBe(false);
    await act(async () => saveBtn!.click());

    expect(harness.writeSystemPrompt).toHaveBeenCalledWith(
      expect.any(String),
      'Imported role text'
    );
    expect(harness.addPreset).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Imported Preset',
        systemPromptId: expect.any(String),
      })
    );
  });

  it('放弃修改会还原未保存改动，且启用空白提示词或提示词读取失败时阻止保存', async () => {
    harness.presets = [
      {
        id: 'custom-1',
        name: 'Original Name',
        skillIds: [],
        mcpServerIds: [],
      },
    ];
    await act(async () => root.render(<PresetsSettings />));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[data-preset-id="custom-1"]')!.click()
    );

    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="Name"]');
    expect(nameInput?.value).toBe('Original Name');
    await act(async () => setInputValue(nameInput!, 'Renamed Draft'));
    expect(findButtonByText('Save changes')?.disabled).toBe(false);

    await act(async () => findButtonByText('Discard')!.click());
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value).toBe(
      'Original Name'
    );
    expect(findButtonByText('Save changes')?.disabled).toBe(true);

    const promptTab = [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(
      (btn) => btn.textContent?.includes('Prompt orchestration')
    );
    await act(async () => promptTab!.click());
    const tailSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Tail"]'
    );
    expect(tailSwitch).not.toBeNull();
    await act(async () => tailSwitch!.click());
    expect(findButtonByText('Save changes')?.disabled).toBe(true);

    const tailTextarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Tail"]'
    );
    await act(async () => setInputValue(tailTextarea!, '   Keep it concise.   '));
    expect(findButtonByText('Save changes')?.disabled).toBe(false);
  });

  it('已保存提示词读取失败时自动切到提示词编排页签显示重试并阻止保存', async () => {
    harness.presets = [
      {
        id: 'broken-1',
        name: 'Broken Prompt Preset',
        skillIds: [],
        mcpServerIds: [],
        systemPromptTailId: 'missing-tail-id',
      },
    ];
    harness.readSystemPrompt.mockImplementation(async (id?: string) => {
      if (id === 'missing-tail-id') return { ok: false as const, error: 'Prompt file missing' };
      return { ok: true as const, content: 'builtin role prompt' };
    });

    await act(async () => root.render(<PresetsSettings />));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[data-preset-id="broken-1"]')!.click()
    );

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Prompt file missing');
    expect(findButtonByText('Retry')).toBeDefined();
    expect(findButtonByText('Save changes')?.disabled).toBe(true);
  });
});

describe('PresetsSettings 未保存改动不随切换选中静默丢失', () => {
  const nameValue = () =>
    container.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value;
  const clickRow = async (id: string) =>
    act(async () =>
      container.querySelector<HTMLButtonElement>(`button[data-preset-id="${id}"]`)!.click()
    );
  const dialogTitle = () => container.querySelector('[data-confirm-dialog] h2')?.textContent;
  const editName = (value: string) =>
    act(async () =>
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, value)
    );

  beforeEach(async () => {
    harness.presets = [
      { id: 'alpha', name: 'Alpha', skillIds: [], mcpServerIds: [] },
      { id: 'beta', name: 'Beta', skillIds: [], mcpServerIds: [] },
    ];
    await act(async () => root.render(<PresetsSettings />));
    await clickRow('alpha');
  });

  it('没改动时点别的预设直接切换，不弹确认', async () => {
    await clickRow('beta');
    expect(dialogTitle()).toBeUndefined();
    expect(nameValue()).toBe('Beta');
  });

  it('有改动时点别的预设先确认：取消留在原预设且改动还在，确认才切走', async () => {
    await editName('Alpha draft');
    await clickRow('beta');
    expect(dialogTitle()).toBe('Unsaved changes');
    expect(nameValue()).toBe('Alpha draft');

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-cancel]')!.click()
    );
    expect(dialogTitle()).toBeUndefined();
    expect(nameValue()).toBe('Alpha draft');

    await clickRow('beta');
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-accept]')!.click()
    );
    expect(nameValue()).toBe('Beta');
    expect(harness.updatePreset).not.toHaveBeenCalled();
  });

  it('有改动时点「新建预设」也先确认', async () => {
    await editName('Alpha draft');
    await act(async () => findButtonByText('New preset')!.click());
    expect(dialogTitle()).toBe('Unsaved changes');
    expect(nameValue()).toBe('Alpha draft');
  });

  it('新建草稿有内容时点窄屏「返回列表」先确认，确认才丢', async () => {
    await act(async () => findButtonByText('New preset')!.click());
    await editName('Draft preset');
    await act(async () => findButtonByText('Back to list')!.click());
    expect(dialogTitle()).toBe('Unsaved changes');
    expect(nameValue()).toBe('Draft preset');

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-accept]')!.click()
    );
    expect(nameValue()).toBe('Alpha');
  });

  it('有改动时筛选掉正在编辑的预设，详情仍留在它上面，改动不丢', async () => {
    await editName('Alpha draft');
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Filter presets..."]'
    );
    await act(async () => setInputValue(searchInput!, 'beta'));
    expect(nameValue()).toBe('Alpha draft');

    await act(async () => setInputValue(searchInput!, ''));
    expect(nameValue()).toBe('Alpha draft');
  });
});
