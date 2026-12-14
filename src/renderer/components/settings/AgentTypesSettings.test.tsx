import type { AgentTypeEntry, McpServerEntry, SkillEntry } from '@shared/types';
import { BUILTIN_AGENT_TYPES } from '@shared/types/assets';
import { parseHTML } from 'linkedom';
import { act, type ChangeEvent, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentTypeEditDialog,
  AgentTypeList,
  AgentTypesSettings,
  isCustomAgentTypeNameAllowed,
} from './AgentTypesSettings';
import { builtinAgentTypeId } from './agentTypesWorkspaceModel';

const harness = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, string | number>) =>
    key.replace(/\{\{(\w+)\}\}/g, (match, token: string) =>
      params?.[token] === undefined ? match : String(params[token])
    ),
  state: {} as Record<string, unknown>,
  pickerProps: [] as Record<string, unknown>[],
  addAgentType: vi.fn(),
  updateAgentType: vi.fn(),
  removeAgentType: vi.fn(),
  toggleBuiltinAgentType: vi.fn(),
  setMaxActiveCoworkers: vi.fn(),
  setSubagentRequestBudget: vi.fn(),
  copyText: vi.fn(async (_text: string) => true),
  addToast: vi.fn(),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: harness.t }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector(harness.state),
}));
vi.mock('@/stores/modelDirectory/useProviders', () => ({
  useMaterializedProviders: () => harness.state.providers,
  useUsableProviders: () => harness.state.providers,
}));
vi.mock('@/lib/copyText', () => ({
  copyText: (text: string) => harness.copyText(text),
}));
vi.mock('@/components/ui/toast', () => ({
  addToast: (payload: unknown) => harness.addToast(payload),
}));
vi.mock('@/hooks/useScrollChain', () => ({
  useScrollChain: () => ({ current: null }),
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
vi.mock('@/components/chat/ModelPicker', () => ({
  MODEL_PICKER_DIALOG_TRIGGER_CLASS: 'form-trigger',
  MODEL_PICKER_FORM_TRIGGER_CLASS: 'form-trigger',
  ModelPicker: (props: Record<string, unknown>) => {
    harness.pickerProps.push(props);
    return (
      <div data-testid="model-picker">
        <button
          type="button"
          data-testid="pick-virtual"
          onClick={() => (props.onSelect as (p: string, m: string) => void)('enso-virtual', 'auto')}
        />
      </div>
    );
  },
}));
vi.mock('@/components/ui/dialog', () => {
  const Wrap = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: Wrap,
    DialogContent: Wrap,
    DialogHeader: Wrap,
    DialogTitle: Wrap,
    DialogPanel: Wrap,
    DialogFooter: Wrap,
  };
});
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
        onChange?.({
          ...event,
          target: event.currentTarget,
          currentTarget: event.currentTarget,
        } as ChangeEvent<HTMLInputElement>)
      }
    />
  ),
}));
vi.mock('@/components/ui/textarea', () => ({
  Textarea: ({
    size: _size,
    unstyled: _unstyled,
    onChange,
    ...props
  }: Omit<ComponentProps<'textarea'>, 'size'> & { size?: string; unstyled?: boolean }) => (
    <textarea
      {...props}
      onChange={onChange}
      onInput={(event) =>
        onChange?.({ ...event, target: event.currentTarget } as ChangeEvent<HTMLTextAreaElement>)
      }
    />
  ),
}));
vi.mock('@/components/ui/select', () => {
  const Wrap = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Select: ({
      children,
      items,
      onValueChange,
    }: {
      children?: ReactNode;
      items?: unknown;
      onValueChange?: (value: string) => void;
    }) => {
      const optionValues = Array.isArray(items)
        ? items.map((item: { value: string }) => item.value)
        : items && typeof items === 'object'
          ? Object.keys(items as Record<string, unknown>)
          : [];
      return (
        <div>
          {children}
          {optionValues.map((value) => (
            <button
              key={value}
              type="button"
              data-select-option={value}
              onClick={() => onValueChange?.(value)}
            />
          ))}
        </div>
      );
    },
    SelectTrigger: Wrap,
    SelectValue: () => null,
    SelectPopup: Wrap,
    SelectItem: Wrap,
  };
});
vi.mock('@/components/ui/switch', () => ({
  Switch: ({
    checked,
    disabled,
    onCheckedChange,
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      disabled={disabled}
      data-switch={checked ? 'on' : 'off'}
      onClick={() => onCheckedChange?.(!checked)}
    />
  ),
}));
vi.mock('./PresetsSettings', () => ({
  PickList: () => null,
  DetailRows: () => null,
  setFilteredIds: (current: string[], filteredIds: string[], selected: boolean) => {
    const vis = new Set(filteredIds);
    if (selected) {
      const extra = filteredIds.filter((id) => !current.includes(id));
      return extra.length === 0 ? current : [...current, ...extra];
    }
    return current.filter((id) => !vis.has(id));
  },
}));

const VIRTUAL_ENTRY = {
  id: 'auto',
  name: 'Auto',
  enabled: true,
  primary: { providerId: 'p1', modelId: 'strong' },
  fallbacks: [],
};

const FIXED_VIRTUAL_TYPE: AgentTypeEntry = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'deep-scout',
  description: 'Deep scout',
  systemPrompt: 'Be thorough.',
  tools: 'readonly' as const,
  modelMode: 'fixed' as const,
  providerId: 'enso-virtual',
  modelId: 'auto',
};

const SAMPLE_SKILLS: SkillEntry[] = [
  {
    id: 'skill-1',
    name: 'code-review',
    description: 'Reviews diffs carefully',
    path: '/skills/code-review',
    source: 'Claude Code',
    enabled: true,
  },
  {
    id: 'skill-2',
    name: 'sql-tuning',
    description: 'Optimizes queries',
    path: '/skills/sql-tuning',
    source: 'Codex',
    enabled: true,
  },
];

const SAMPLE_MCP: McpServerEntry[] = [
  {
    id: 'mcp-1',
    name: 'github',
    description: 'GitHub issues and PRs',
    transport: 'http',
    url: 'https://mcp.github.test',
    source: 'Local',
    enabled: true,
  },
];

beforeEach(() => {
  harness.pickerProps = [];
  harness.addAgentType.mockReset();
  harness.updateAgentType.mockReset();
  harness.removeAgentType.mockReset();
  harness.toggleBuiltinAgentType.mockReset();
  harness.setMaxActiveCoworkers.mockReset();
  harness.copyText.mockClear();
  harness.addToast.mockClear();

  harness.addAgentType.mockImplementation((payload: Omit<AgentTypeEntry, 'id'>) => {
    const created: AgentTypeEntry = { ...payload, id: 'created-agent-id' };
    harness.state.agentTypes = [...(harness.state.agentTypes as AgentTypeEntry[]), created];
    return created;
  });
  harness.updateAgentType.mockImplementation((id: string, updates: Partial<AgentTypeEntry>) => {
    harness.state.agentTypes = (harness.state.agentTypes as AgentTypeEntry[]).map((entry) =>
      entry.id === id ? { ...entry, ...updates } : entry
    );
  });
  harness.removeAgentType.mockImplementation((id: string) => {
    harness.state.agentTypes = (harness.state.agentTypes as AgentTypeEntry[]).filter(
      (entry) => entry.id !== id
    );
  });
  harness.toggleBuiltinAgentType.mockImplementation((name: string, enabled: boolean) => {
    const current = harness.state.disabledBuiltinAgentTypes as string[];
    harness.state.disabledBuiltinAgentTypes = enabled
      ? current.filter((item) => item !== name)
      : [...new Set([...current, name])];
  });
  harness.setMaxActiveCoworkers.mockImplementation((value: number) => {
    harness.state.maxActiveCoworkers = value;
  });
  harness.setSubagentRequestBudget.mockImplementation((value: number) => {
    harness.state.subagentRequestBudget = value;
  });

  harness.state = {
    providers: [
      {
        id: 'p1',
        name: 'p1',
        enabled: true,
        api: 'anthropic-messages',
        models: [{ id: 'strong' }],
      },
    ],
    agentTypes: [FIXED_VIRTUAL_TYPE],
    virtualModels: [VIRTUAL_ENTRY],
    disabledBuiltinAgentTypes: [],
    maxActiveCoworkers: 5,
    subagentRequestBudget: 200,
    skills: [],
    mcpServers: [],
    subagentModelsEnabled: true,
    subagentModels: [{ id: 'm1', providerId: 'p1', modelId: 'strong', description: 'x' }],
    addAgentType: harness.addAgentType,
    updateAgentType: harness.updateAgentType,
    removeAgentType: harness.removeAgentType,
    toggleBuiltinAgentType: harness.toggleBuiltinAgentType,
    setMaxActiveCoworkers: harness.setMaxActiveCoworkers,
    setSubagentRequestBudget: harness.setSubagentRequestBudget,
  };
});

let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  el.value = value;
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

describe('AgentTypeEditDialog 固定模型走统一选择器', () => {
  it('虚拟绑定原样交给 ModelPicker，并带虚拟模型清单', () => {
    renderToStaticMarkup(<AgentTypeEditDialog entry={FIXED_VIRTUAL_TYPE} onClose={() => {}} />);
    const picker = harness.pickerProps.find((props) => props.providerId === 'enso-virtual');
    expect(picker).toBeDefined();
    expect(picker?.modelId).toBe('auto');
    expect(picker?.virtualModels).toEqual([VIRTUAL_ENTRY]);
    expect(picker?.modelCapabilityOverrides).toEqual({});
  });

  it('已有档位的条目把档位作为可编辑覆盖传给 ModelPicker', () => {
    renderToStaticMarkup(
      <AgentTypeEditDialog
        entry={{ ...FIXED_VIRTUAL_TYPE, reasoning: 'on', thinkingLevel: 'high' }}
        onClose={() => {}}
      />
    );
    const picker = harness.pickerProps.find((props) => props.providerId === 'enso-virtual');
    expect(picker?.modelCapabilityOverrides).toEqual({ reasoning: 'on', thinkingLevel: 'high' });
  });

  it('选中虚拟条目后保存，条目保持虚拟引用', async () => {
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing test root');
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <AgentTypeEditDialog
          entry={{ ...FIXED_VIRTUAL_TYPE, providerId: 'p1', modelId: 'strong' }}
          onClose={() => {}}
        />
      )
    );
    const pick = container.querySelector(
      '[data-testid="pick-virtual"]'
    ) as unknown as HTMLButtonElement | null;
    expect(pick).not.toBeNull();
    await act(async () => pick?.click());
    const save = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Save'
    );
    expect(save).toBeDefined();
    await act(async () => save?.click());
    expect(harness.updateAgentType).toHaveBeenCalledTimes(1);
    expect(harness.updateAgentType.mock.calls[0]?.[1]).toMatchObject({
      modelMode: 'fixed',
      providerId: 'enso-virtual',
      modelId: 'auto',
    });
  });
});

describe('AgentTypeList 展示', () => {
  it('固定虚拟绑定的行显示虚拟条目名', () => {
    const markup = renderToStaticMarkup(<AgentTypeList hasSubagentModels />);
    expect(markup).toContain('Auto');
    expect(markup).not.toContain('enso-virtual / auto');
  });

  it('跟随会话模型的行显示类型级思考档位', () => {
    harness.state.agentTypes = [{ ...FOLLOW_TYPE, reasoning: 'on', thinkingLevel: 'low' }];
    const markup = renderToStaticMarkup(<AgentTypeList hasSubagentModels />);
    expect(markup).toContain('Thinking level: low');
  });

  it('主代理挑选的行不显示思考档位', () => {
    harness.state.agentTypes = [
      { ...FOLLOW_TYPE, modelMode: 'agent_pick', reasoning: 'on', thinkingLevel: 'low' },
    ];
    const markup = renderToStaticMarkup(<AgentTypeList hasSubagentModels />);
    expect(markup).not.toContain('Thinking level');
  });
});

const FOLLOW_TYPE: AgentTypeEntry = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'cheap-scout',
  description: 'Cheap scout',
  systemPrompt: 'Be quick.',
  tools: 'readonly' as const,
  modelMode: 'follow' as const,
};

async function mountDialog(entry: Parameters<typeof AgentTypeEditDialog>[0]['entry']) {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = dom.document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  root = createRoot(container);
  await act(async () => root?.render(<AgentTypeEditDialog entry={entry} onClose={() => {}} />));
  const option = (value: string) =>
    container.querySelector(
      `[data-select-option="${value}"]`
    ) as unknown as HTMLButtonElement | null;
  const save = async () => {
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Save'
    );
    expect(button).toBeDefined();
    await act(async () => button?.click());
    return harness.updateAgentType.mock.calls[0]?.[1] as Record<string, unknown>;
  };
  return { option, save };
}

describe('AgentTypeEditDialog 思考档位与模型选型模式', () => {
  it('跟随会话模型选 low，保存写入 thinkingLevel', async () => {
    const { option, save } = await mountDialog(FOLLOW_TYPE);
    expect(option('low')).not.toBeNull();
    await act(async () => option('low')?.click());
    const payload = await save();
    expect(payload).toMatchObject({ modelMode: 'follow', reasoning: 'on', thinkingLevel: 'low' });
    expect(payload).not.toHaveProperty('providerId');
  });

  it('跟随会话模型改回「跟随」，清掉旧推理覆盖', async () => {
    const { option, save } = await mountDialog({
      ...FOLLOW_TYPE,
      reasoning: 'on',
      thinkingLevel: 'low',
    });
    await act(async () => option('inherit')?.click());
    const payload = await save();
    expect(payload.reasoning).toBeUndefined();
    expect(payload.thinkingLevel).toBeUndefined();
  });

  it('跟随会话模型选关闭，保存 reasoning off', async () => {
    const { option, save } = await mountDialog(FOLLOW_TYPE);
    await act(async () => option('off')?.click());
    const payload = await save();
    expect(payload).toMatchObject({ reasoning: 'off' });
    expect(payload.thinkingLevel).toBeUndefined();
  });

  it('主代理挑选不出现档位选择，也不保存旧档位', async () => {
    const { option, save } = await mountDialog({
      ...FOLLOW_TYPE,
      modelMode: 'agent_pick',
      reasoning: 'on',
      thinkingLevel: 'high',
    });
    expect(option('low')).toBeNull();
    expect(option('inherit')).toBeNull();
    const payload = await save();
    expect(payload.reasoning).toBeUndefined();
    expect(payload.thinkingLevel).toBeUndefined();
  });

  it('固定模型档位仍走 ModelPicker，不额外出现独立选择器并照常保存', async () => {
    const { option, save } = await mountDialog({
      ...FIXED_VIRTUAL_TYPE,
      reasoning: 'on',
      thinkingLevel: 'high',
    });
    expect(option('low')).toBeNull();
    const payload = await save();
    expect(payload).toMatchObject({
      modelMode: 'fixed',
      providerId: 'enso-virtual',
      modelId: 'auto',
      reasoning: 'on',
      thinkingLevel: 'high',
    });
  });
});

async function mountWorkspace(props: ComponentProps<typeof AgentTypesSettings> = {}) {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  for (const name of [
    'HTMLElement',
    'Element',
    'Node',
    'HTMLInputElement',
    'Event',
    'CustomEvent',
  ] as const) {
    const value = (dom as unknown as Record<string, unknown>)[name];
    if (value) vi.stubGlobal(name, value);
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // linkedom 没有焦点模型：focus() 记下元素，activeElement 读回它
  let activeElement: Element | null = null;
  Object.defineProperty(
    (dom as unknown as { HTMLElement: { prototype: object } }).HTMLElement.prototype,
    'focus',
    {
      configurable: true,
      value(this: Element) {
        activeElement = this;
      },
    }
  );
  Object.defineProperty(dom.document, 'activeElement', {
    configurable: true,
    get: () => activeElement,
  });
  const container = dom.document.getElementById('root') as unknown as HTMLElement | null;
  if (!container) throw new Error('Missing test root');
  root = createRoot(container);
  const rerender = async (nextProps: ComponentProps<typeof AgentTypesSettings> = props) => {
    await act(async () => root?.render(<AgentTypesSettings {...nextProps} />));
  };
  await rerender(props);

  const findButton = (text: string) =>
    [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === text || btn.textContent?.includes(text)
    ) as unknown as HTMLButtonElement | undefined;
  const clickRow = async (id: string) => {
    const row = container.querySelector(
      `button[data-agent-type-id="${id}"]`
    ) as unknown as HTMLButtonElement | null;
    expect(row).not.toBeNull();
    await act(async () => row?.click());
  };

  return { container, rerender, findButton, clickRow };
}

describe('AgentTypesSettings 单列清单与全宽详情子视图', () => {
  it('初始渲染单列清单与顶部 maxActiveCoworkers，支持列表行内开关及进入内置详情复制提示词并返回', async () => {
    const { container, clickRow, findButton, rerender } = await mountWorkspace();

    expect(container.querySelector('[data-settings-row="agents.root"]')).not.toBeNull();
    const coworkerRow = container.querySelector('[data-settings-row="agents.maxActiveCoworkers"]');
    expect(coworkerRow).not.toBeNull();
    expect(container.textContent).toContain(
      `Built-in ${1 + BUILTIN_AGENT_TYPES.length} · Custom 1`
    );
    expect(findButton('Back to agent types')).toBeUndefined();

    const option8 = coworkerRow?.querySelector(
      '[data-select-option="8"]'
    ) as unknown as HTMLButtonElement | null;
    expect(option8).not.toBeNull();
    await act(async () => option8?.click());
    expect(harness.setMaxActiveCoworkers).toHaveBeenCalledWith(8);

    // 子代理请求额度就在同一分组里：数字输入 + 一句按 Run 计的说明
    const budgetRow = container.querySelector(
      '[data-settings-row="agents.subagentRequestBudget"]'
    );
    expect(budgetRow).not.toBeNull();
    expect(budgetRow?.textContent).toContain('0 turns the limit off');
    const budgetInput = budgetRow?.querySelector('input') as HTMLInputElement | null;
    expect(budgetInput?.value).toBe('200');
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )?.set;
    await act(async () => {
      if (!budgetInput) return;
      setValue?.call(budgetInput, '600');
      budgetInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // 失焦提交；state 已在这一轮渲染里更新，单独一次 act 才能读到新的草稿
    await act(async () => {
      budgetInput?.dispatchEvent(new Event('focusout', { bubbles: true }));
    });
    expect(harness.setSubagentRequestBudget).toHaveBeenCalledWith(600);

    const scoutRowSwitch = container.querySelector(
      `[data-agent-row-id="${builtinAgentTypeId('scout')}"] button[role="switch"]`
    ) as unknown as HTMLButtonElement | null;
    expect(scoutRowSwitch?.getAttribute('aria-checked')).toBe('true');
    await act(async () => scoutRowSwitch?.click());
    expect(harness.toggleBuiltinAgentType).toHaveBeenCalledWith('scout', false);
    expect(findButton('Back to agent types')).toBeUndefined();

    await rerender();
    expect(
      container
        .querySelector(`[data-agent-row-id="${builtinAgentTypeId('scout')}"] button[role="switch"]`)
        ?.getAttribute('aria-checked')
    ).toBe('false');

    await clickRow(builtinAgentTypeId('scout'));
    expect(findButton('Back to agent types')).toBeDefined();
    expect(container.querySelector('[data-settings-row="agents.maxActiveCoworkers"]')).toBeNull();
    expect(container.textContent).toContain('agent_type="scout"');
    expect(container.textContent).toContain(BUILTIN_AGENT_TYPES[0]?.systemPrompt ?? '');

    const copyBtn = findButton('Copy');
    expect(copyBtn).toBeDefined();
    await act(async () => copyBtn?.click());
    expect(harness.copyText).toHaveBeenCalledWith(BUILTIN_AGENT_TYPES[0]?.systemPrompt);

    const detailToggle = container.querySelector(
      'button[role="switch"]'
    ) as unknown as HTMLButtonElement;
    expect(detailToggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => detailToggle.click());
    expect(harness.toggleBuiltinAgentType).toHaveBeenCalledWith('scout', true);

    await act(async () => findButton('Back to agent types')?.click());
    expect(
      container.querySelector('[data-settings-row="agents.maxActiveCoworkers"]')
    ).not.toBeNull();
  });

  it('未配置子代理模型时顶部展示琥珀色警告条，点击跳转回调生效', async () => {
    harness.state.subagentModelsEnabled = false;
    const onOpenSubagentModels = vi.fn();
    const { container, findButton } = await mountWorkspace({ onOpenSubagentModels });

    expect(container.textContent).toContain('Subagent models not configured warning');
    const jumpBtn = findButton('Configure in Model Center');
    expect(jumpBtn).toBeDefined();
    await act(async () => jumpBtn?.click());
    expect(onOpenSubagentModels).toHaveBeenCalledTimes(1);
  });

  it('支持筛选胶囊、搜索清空与查看 general 只读详情后返回', async () => {
    const { container, clickRow, findButton } = await mountWorkspace();

    await clickRow('general');
    expect(container.textContent).toContain('agent_type="general"');
    expect(container.textContent).toContain('Cannot be modified or disabled');

    await act(async () => findButton('Back to agent types')?.click());

    const customFilter = container.querySelector(
      'button[data-agent-filter="custom"]'
    ) as unknown as HTMLButtonElement;
    await act(async () => customFilter.click());
    expect(container.querySelectorAll('button[data-agent-type-id]').length).toBe(1);
    expect(container.querySelector('button[data-agent-type-id="general"]')).toBeNull();

    const searchInput = container.querySelector(
      'input[aria-label="Filter agent types..."]'
    ) as unknown as HTMLInputElement;
    await act(async () => setControlValue(searchInput, 'no-such-agent'));
    expect(container.textContent).toContain('No results');

    const clearBtn = findButton('Clear filter');
    expect(clearBtn).toBeDefined();
    await act(async () => clearBtn?.click());
    expect(container.querySelectorAll('button[data-agent-type-id]').length).toBe(
      1 + BUILTIN_AGENT_TYPES.length + 1
    );
  });

  it('列表行内删除自定义类型不进入详情页，且确认后移除条目', async () => {
    const { container, findButton, rerender } = await mountWorkspace();

    const inlineDelete = container.querySelector(
      `[data-agent-row-id="${FIXED_VIRTUAL_TYPE.id}"] button[aria-label="Delete"]`
    ) as unknown as HTMLButtonElement | null;
    expect(inlineDelete).not.toBeNull();
    await act(async () => inlineDelete?.click());

    expect(findButton('Back to agent types')).toBeUndefined();
    expect(container.querySelector('[data-confirm-dialog] h2')?.textContent).toBe(
      'Delete agent type?'
    );
    await act(async () => {
      (container.querySelector('[data-confirm-accept]') as unknown as HTMLButtonElement).click();
    });
    expect(harness.removeAgentType).toHaveBeenCalledWith(FIXED_VIRTUAL_TYPE.id);

    await rerender();
    expect(container.querySelector(`[data-agent-row-id="${FIXED_VIRTUAL_TYPE.id}"]`)).toBeNull();
    expect(
      container.querySelector('[data-settings-row="agents.maxActiveCoworkers"]')
    ).not.toBeNull();
  });

  it('覆盖内置后进入新覆盖详情页，点 Restore built-in 确认删除覆盖并切回恢复的内置详情页', async () => {
    const { container, clickRow, findButton, rerender } = await mountWorkspace();

    await clickRow(builtinAgentTypeId('scout'));
    const customizeBtn = findButton('Customize override');
    expect(customizeBtn).toBeDefined();
    await act(async () => customizeBtn?.click());

    const nameInput = container.querySelector(
      'input[aria-label="Name (slug)"]'
    ) as unknown as HTMLInputElement;
    expect(nameInput.value).toBe('scout');
    expect(container.textContent).toContain('Overrides built-in');

    const createBtn = findButton('Create type');
    expect(createBtn?.disabled).toBe(false);
    await act(async () => createBtn?.click());
    expect(harness.addAgentType).toHaveBeenCalledTimes(1);
    expect(harness.addAgentType.mock.calls[0]?.[0]).toMatchObject({ name: 'scout' });

    await rerender();
    const restoreBtn = findButton('Restore built-in');
    expect(restoreBtn).toBeDefined();
    await act(async () => restoreBtn?.click());

    expect(container.querySelector('[data-confirm-dialog] h2')?.textContent).toBe(
      'Restore built-in?'
    );
    await act(async () => {
      (container.querySelector('[data-confirm-accept]') as unknown as HTMLButtonElement).click();
    });
    expect(harness.removeAgentType).toHaveBeenCalledWith('created-agent-id');

    await rerender();
    expect(container.textContent).toContain('agent_type="scout"');
    expect(container.textContent).toContain('Built-in system prompt');
  });

  it('自定义类型原位编辑三页签（基础与模型 / 提示词 / 技能与 MCP）并保留校验、返回未保存确认与删除返回清单', async () => {
    harness.state.skills = SAMPLE_SKILLS;
    harness.state.mcpServers = SAMPLE_MCP;
    harness.state.agentTypes = [FOLLOW_TYPE, FIXED_VIRTUAL_TYPE];
    const { container, clickRow, findButton, rerender } = await mountWorkspace();

    await clickRow(FOLLOW_TYPE.id);
    const nameInput = container.querySelector(
      'input[aria-label="Name (slug)"]'
    ) as unknown as HTMLInputElement;
    expect(nameInput.value).toBe('cheap-scout');
    expect(findButton('Save changes')?.disabled).toBe(true);
    expect(findButton('Discard')).toBeUndefined();

    expect(isCustomAgentTypeNameAllowed('enso')).toBe(false);
    await act(async () => setControlValue(nameInput, 'enso'));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'This Agent name is reserved'
    );
    expect(findButton('Save changes')?.disabled).toBe(true);

    await act(async () => setControlValue(nameInput, 'fast-scout'));
    const allToolsBtn = container.querySelector(
      'button[data-toolset="all"]'
    ) as unknown as HTMLButtonElement;
    await act(async () => allToolsBtn.click());

    await act(async () => findButton('Back to agent types')?.click());
    expect(container.querySelector('[data-confirm-dialog] h2')?.textContent).toBe(
      'Unsaved changes'
    );
    await act(async () => {
      (container.querySelector('[data-confirm-cancel]') as unknown as HTMLButtonElement).click();
    });
    expect(
      (container.querySelector('input[aria-label="Name (slug)"]') as unknown as HTMLInputElement)
        .value
    ).toBe('fast-scout');

    const promptTab = container.querySelector(
      'button[data-agent-tab="prompt"]'
    ) as unknown as HTMLButtonElement;
    await act(async () => promptTab.click());
    const promptArea = container.querySelector(
      'textarea[aria-label="System prompt"]'
    ) as unknown as HTMLTextAreaElement;
    await act(async () => setControlValue(promptArea, 'Inspect carefully.'));
    expect(promptTab.textContent).toContain('18 chars');

    const abilitiesTab = container.querySelector(
      'button[data-agent-tab="abilities"]'
    ) as unknown as HTMLButtonElement;
    await act(async () => abilitiesTab.click());
    const selectAllButtons = [...container.querySelectorAll('button')].filter(
      (btn) => btn.textContent?.trim() === 'Select all'
    ) as unknown as HTMLButtonElement[];
    expect(selectAllButtons.length).toBe(2);
    await act(async () => selectAllButtons[0]?.click());
    await act(async () => selectAllButtons[1]?.click());
    expect(abilitiesTab.textContent).toContain('3');

    const saveBtn = findButton('Save changes');
    expect(saveBtn?.disabled).toBe(false);
    await act(async () => saveBtn?.click());
    expect(harness.updateAgentType).toHaveBeenCalledWith(
      FOLLOW_TYPE.id,
      expect.objectContaining({
        name: 'fast-scout',
        tools: 'all',
        systemPrompt: 'Inspect carefully.',
        skillIds: ['skill-1', 'skill-2'],
        mcpServerIds: ['mcp-1'],
      })
    );

    await rerender();
    const deleteBtn = container.querySelector(
      'button[aria-label="Delete"]'
    ) as unknown as HTMLButtonElement;
    expect(deleteBtn).not.toBeNull();
    await act(async () => deleteBtn.click());
    expect(container.querySelector('[data-confirm-dialog] h2')?.textContent).toBe(
      'Delete agent type?'
    );
    await act(async () => {
      (container.querySelector('[data-confirm-accept]') as unknown as HTMLButtonElement).click();
    });
    expect(harness.removeAgentType).toHaveBeenCalledWith(FOLLOW_TYPE.id);

    await rerender();
    expect(findButton('Back to agent types')).toBeUndefined();
    expect(
      container.querySelector('[data-settings-row="agents.maxActiveCoworkers"]')
    ).not.toBeNull();
  });

  it('缺少 modelMode 且未绑定固定模型的旧自定义条目在列表与编辑器统一按 follow 解析', async () => {
    const legacyFollowEntry: AgentTypeEntry = {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'legacy-follow',
      description: 'Legacy entry',
      systemPrompt: 'Stay brief.',
      tools: 'readonly',
    };
    harness.state.agentTypes = [legacyFollowEntry];
    const { container, clickRow, findButton } = await mountWorkspace();

    const row = container.querySelector(`button[data-agent-type-id="${legacyFollowEntry.id}"]`);
    expect(row?.textContent).toContain('Follows the conversation model');

    await clickRow(legacyFollowEntry.id);
    expect(
      container.querySelector('button[data-model-mode="follow"]')?.getAttribute('aria-checked')
    ).toBe('true');
    expect(
      container.querySelector('button[data-model-mode="agent_pick"]')?.getAttribute('aria-checked')
    ).toBe('false');
    expect(findButton('Save changes')?.disabled).toBe(true);
    expect(findButton('Discard')).toBeUndefined();
  });

  it('新建子代理未输入任何改动时直接返回列表，输入后才触发未保存确认', async () => {
    const { container, findButton } = await mountWorkspace();

    await act(async () => findButton('New agent type')?.click());
    expect(findButton('Create type')?.disabled).toBe(true);
    expect(findButton('Discard')).toBeUndefined();

    await act(async () => findButton('Back to agent types')?.click());
    expect(container.querySelector('[data-confirm-dialog]')).toBeNull();
    expect(
      container.querySelector('[data-settings-row="agents.maxActiveCoworkers"]')
    ).not.toBeNull();

    await act(async () => findButton('New agent type')?.click());
    const nameInput = container.querySelector(
      'input[aria-label="Name (slug)"]'
    ) as unknown as HTMLInputElement;
    await act(async () => setControlValue(nameInput, 'my-agent'));
    expect(findButton('Discard')).toBeDefined();

    await act(async () => findButton('Back to agent types')?.click());
    expect(container.querySelector('[data-confirm-dialog] h2')?.textContent).toBe(
      'Unsaved changes'
    );
  });

  it('详情页打开时设置搜索定位到清单行，回到清单并露出该行；同一定位只生效一次', async () => {
    const { container, clickRow, findButton, rerender } = await mountWorkspace();

    await clickRow(builtinAgentTypeId('scout'));
    expect(container.querySelector('[data-settings-row="agents.maxActiveCoworkers"]')).toBeNull();

    await rerender({ revealRowId: 'agents.maxActiveCoworkers' });
    expect(findButton('Back to agent types')).toBeUndefined();
    expect(
      container.querySelector('[data-settings-row="agents.maxActiveCoworkers"]')
    ).not.toBeNull();

    await clickRow(builtinAgentTypeId('scout'));
    await rerender({ revealRowId: 'agents.maxActiveCoworkers' });
    expect(findButton('Back to agent types')).toBeDefined();
  });

  it('编辑器有未保存改动时，搜索定位到清单行先弹未保存确认，确认后回到清单', async () => {
    harness.state.agentTypes = [FOLLOW_TYPE];
    const { container, clickRow, findButton, rerender } = await mountWorkspace();

    await clickRow(FOLLOW_TYPE.id);
    const nameInput = container.querySelector(
      'input[aria-label="Name (slug)"]'
    ) as unknown as HTMLInputElement;
    await act(async () => setControlValue(nameInput, 'renamed-scout'));

    await rerender({ revealRowId: 'agents.root' });
    expect(container.querySelector('[data-confirm-dialog] h2')?.textContent).toBe(
      'Unsaved changes'
    );
    expect(findButton('Back to agent types')).toBeDefined();

    await act(async () => {
      (container.querySelector('[data-confirm-accept]') as unknown as HTMLButtonElement).click();
    });
    expect(findButton('Back to agent types')).toBeUndefined();
    expect(
      container.querySelector('[data-settings-row="agents.maxActiveCoworkers"]')
    ).not.toBeNull();
  });

  it('点行进入详情时焦点落到返回按钮，返回后焦点回到原来那一行', async () => {
    const { container, clickRow, findButton } = await mountWorkspace();
    const scoutId = builtinAgentTypeId('scout');

    await clickRow(scoutId);
    const backBtn = findButton('Back to agent types');
    expect(backBtn).toBeDefined();
    expect(document.activeElement).toBe(backBtn);

    await act(async () => backBtn?.click());
    const row = container.querySelector(`button[data-agent-type-id="${scoutId}"]`);
    expect(row).not.toBeNull();
    expect(document.activeElement).toBe(row);
  });
});
