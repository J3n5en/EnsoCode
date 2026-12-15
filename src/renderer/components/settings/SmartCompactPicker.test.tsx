import type { BackgroundCompaction } from '@shared/backgroundCompaction';
import type { ContinuousMemoryTrigger } from '@shared/continuousMemoryTrigger';
import { parseHTML } from 'linkedom';
import { act, type ReactNode, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const store = {
    state: {} as Record<string, unknown>,
    set(patch: Record<string, unknown>) {
      store.state = { ...store.state, ...patch };
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { store };
});

function initialState() {
  const { store } = harness;
  return {
    compactStrategy: 'standard',
    smartCompactEnabled: false,
    smartCompactModel: null,
    smartCompactMode: 'auto',
    continuousMemoryTrigger: {
      mode: 'ratio',
      ratio: 0.5,
      tokens: 81_000,
    } as ContinuousMemoryTrigger,
    backgroundCompaction: {
      enabled: false,
      ratio: 0.65,
      claudeNative: false,
    } as BackgroundCompaction,
    setCompactStrategy: (compactStrategy: string) => store.set({ compactStrategy }),
    setSmartCompactModel: vi.fn(),
    setSmartCompactMode: vi.fn(),
    setContinuousMemoryTrigger: (patch: Partial<ContinuousMemoryTrigger>) =>
      store.set({
        continuousMemoryTrigger: {
          ...(store.state.continuousMemoryTrigger as ContinuousMemoryTrigger),
          ...patch,
        },
      }),
    setBackgroundCompaction: (patch: Partial<BackgroundCompaction>) =>
      store.set({
        backgroundCompaction: {
          ...(store.state.backgroundCompaction as BackgroundCompaction),
          ...patch,
        },
      }),
  };
}

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    locale: 'en',
    t: (key: string, params?: Record<string, string | number>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params?.[name] ?? '')),
  }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: Record<string, unknown>) => unknown) =>
    select(useSyncExternalStore(harness.store.subscribe, () => harness.store.state)),
}));
vi.mock('@/stores/modelDirectory/useProviders', () => ({ useOneShotProviders: () => [] }));
vi.mock('@/components/chat/ModelPicker', () => ({
  MODEL_PICKER_FORM_TRIGGER_CLASS: 'form-trigger',
  ModelPicker: () => null,
}));
vi.mock('./NewSessionBadge', () => ({ NewSessionBadge: () => null }));
vi.mock('./kit', () => {
  const Row = ({
    children,
    rowId,
    label,
    description,
  }: {
    children?: ReactNode;
    rowId?: string;
    label?: ReactNode;
    description?: ReactNode;
  }) => (
    <div data-settings-row={rowId}>
      <p data-label="true">{label}</p>
      <p data-description="true">{description}</p>
      {children}
    </div>
  );
  return {
    SettingsRow: Row,
    SettingsSubRow: Row,
    SettingsButton: ({ children }: { children?: ReactNode }) => (
      <button type="button">{children}</button>
    ),
    SettingsSelect: ({
      value,
      onValueChange,
      options,
    }: {
      value: string;
      onValueChange: (value: string) => void;
      options: { value: string }[];
    }) => (
      <div data-select={value}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            data-strategy={option.value}
            onClick={() => onValueChange(option.value)}
          />
        ))}
      </div>
    ),
    SettingsSegmented: ({
      value,
      onValueChange,
      options,
    }: {
      value: string;
      onValueChange: (value: string) => void;
      options: { value: string }[];
    }) => (
      <div data-segmented={value}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            data-mode={option.value}
            onClick={() => onValueChange(option.value)}
          />
        ))}
      </div>
    ),
    SettingsStepper: ({
      value,
      onValueChange,
      min,
      max,
      step,
    }: {
      value: number;
      onValueChange?: (value: number) => void;
      min?: number;
      max?: number;
      step?: number;
    }) => (
      <output data-stepper={value} data-min={min} data-max={max} data-step={step}>
        <button type="button" data-step-up onClick={() => onValueChange?.(value + (step ?? 1))} />
      </output>
    ),
    SettingsSwitch: ({
      checked,
      onCheckedChange,
    }: {
      checked: boolean;
      onCheckedChange: (checked: boolean) => void;
    }) => (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        data-background-switch="true"
        onClick={() => onCheckedChange(!checked)}
      />
    ),
  };
});

import { SmartCompactPicker } from './SmartCompactPicker';

let root: Root;
let container: HTMLElement;
const q = (selector: string) => container.querySelector(selector);
const click = async (selector: string) => {
  await act(async () => (q(selector) as HTMLElement).click());
};

beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  harness.store.state = initialState();
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => root.render(<SmartCompactPicker />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('SmartCompactPicker continuous memory options', () => {
  it('选持续记忆时展开触发选项，切走后收起', async () => {
    expect(q('[data-continuous-memory-trigger]')).toBeNull();
    await click('[data-strategy="continuous-memory"]');
    expect(
      q('[data-continuous-memory-trigger]')?.getAttribute('data-continuous-memory-trigger')
    ).toBe('ratio');
    await click('[data-strategy="smart"]');
    expect(q('[data-continuous-memory-trigger]')).toBeNull();
  });

  it('比例模式显示百分比与窗口换算，切到固定阈值后只显示阈值', async () => {
    await click('[data-strategy="continuous-memory"]');
    const ratioRow = q('[data-settings-row="runtime.continuous-memory-ratio"]');
    expect(ratioRow?.querySelector('[data-stepper]')?.getAttribute('data-stepper')).toBe('50');
    expect(ratioRow?.textContent).toContain('about 500K');
    expect(ratioRow?.textContent).toContain('about 100K');
    expect(q('[data-settings-row="runtime.continuous-memory-tokens"]')).toBeNull();

    await click('[data-mode="calibrated"]');
    expect(q('[data-settings-row="runtime.continuous-memory-ratio"]')).toBeNull();
    expect(
      q('[data-settings-row="runtime.continuous-memory-tokens"] [data-stepper]')?.getAttribute(
        'data-stepper'
      )
    ).toBe('81000');
  });
});

describe('SmartCompactPicker background compaction', () => {
  const switchRow = () => q('[data-settings-row="runtime.background-compaction"]');
  const ratioRow = () => q('[data-settings-row="runtime.background-compaction-ratio"]');
  const nativeRow = () => q('[data-settings-row="runtime.background-compaction-claude-native"]');
  const compaction = () => harness.store.state.backgroundCompaction as BackgroundCompaction;

  it('标准与智能压缩显示开关，Codex 原生和持续记忆不显示', async () => {
    expect(switchRow()).not.toBeNull();
    expect(ratioRow()).toBeNull();

    await click('[data-strategy="smart"]');
    expect(switchRow()).not.toBeNull();

    await click('[data-strategy="codex-native"]');
    expect(switchRow()).toBeNull();
    expect(ratioRow()).toBeNull();
    expect(nativeRow()).toBeNull();

    await click('[data-strategy="continuous-memory"]');
    expect(switchRow()).toBeNull();
    expect(nativeRow()).toBeNull();
    expect(q('[data-continuous-memory-trigger]')).not.toBeNull();
  });

  it('打开后出现比例步进，步进把百分比写回 ratio', async () => {
    await click('[data-background-switch="true"]');
    const row = ratioRow();
    const stepper = row?.querySelector('[data-stepper]');
    expect(stepper?.getAttribute('data-stepper')).toBe('65');
    expect(stepper?.getAttribute('data-min')).toBe('50');
    expect(stepper?.getAttribute('data-max')).toBe('90');
    expect(stepper?.getAttribute('data-step')).toBe('5');
    await click('[data-settings-row="runtime.background-compaction-ratio"] [data-step-up]');
    expect((harness.store.state.backgroundCompaction as BackgroundCompaction).ratio).toBe(0.7);
  });

  it('打开后出现 Claude 原生压缩子选项，默认关，点开写回 claudeNative', async () => {
    expect(nativeRow()).toBeNull();

    await click('[data-background-switch="true"]');
    const row = nativeRow();
    expect(row).not.toBeNull();
    expect(ratioRow()?.nextElementSibling).toBe(row);
    expect(row?.textContent).toContain('Claude native compaction (experimental)');
    expect(row?.textContent).toContain("Requests that carry the block don't use message threads.");
    expect(row?.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
    expect(compaction().claudeNative).toBe(false);

    await click(
      '[data-settings-row="runtime.background-compaction-claude-native"] [role="switch"]'
    );
    expect(compaction()).toEqual({ enabled: true, ratio: 0.65, claudeNative: true });

    await click('[data-settings-row="runtime.background-compaction"] [role="switch"]');
    expect(nativeRow()).toBeNull();
    expect(ratioRow()).toBeNull();
  });
});
