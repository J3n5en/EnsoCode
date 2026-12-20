import type { ModelProvider } from '@shared/types';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ClassifierModelPicker } from './ClassifierModelPicker';

const chatProviders: ModelProvider[] = [
  {
    id: 'api',
    name: 'API entry',
    api: 'openai-completions',
    apiKey: 'secret',
    baseUrl: 'https://example.test/v1',
    enabled: true,
    models: [{ id: 'gpt-mini', label: 'GPT Mini' }],
  },
];

const classifierProviders: ModelProvider[] = [
  ...chatProviders,
  {
    id: 'typesafe',
    name: 'Jev',
    api: 'typesafe-system-one',
    apiKey: 'jev-secret',
    baseUrl: 'https://api.typesafe.ai',
    catalogId: 'typesafe',
    enabled: true,
    models: [{ id: 'jev-1.16', label: 'Jev 1.16' }],
  },
];

const harness = vi.hoisted(() => ({
  state: {
    classifierModel: null as { providerId: string; modelId: string } | null,
    classifierTimeoutMs: 4000,
  },
  setClassifierModel: vi.fn(),
  setClassifierTimeoutMs: vi.fn(),
  pickerProps: null as Record<string, unknown> | null,
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      classifierModel: harness.state.classifierModel,
      classifierTimeoutMs: harness.state.classifierTimeoutMs,
      setClassifierModel: harness.setClassifierModel,
      setClassifierTimeoutMs: harness.setClassifierTimeoutMs,
    }),
}));

vi.mock('@/stores/modelDirectory/useProviders', () => ({
  useOneShotProviders: () => chatProviders,
  useUsableClassifierProviders: () => classifierProviders,
}));

vi.mock('@/components/chat/ModelPicker', () => ({
  MODEL_PICKER_FORM_TRIGGER_CLASS: 'form-trigger',
  ModelPicker: (props: Record<string, unknown>) => {
    harness.pickerProps = props;
    return createElement('i', {
      'data-classifier-picker': 'true',
      'data-reasoning-controls': String(props.showReasoningControls),
    });
  },
}));

describe('ClassifierModelPicker', () => {
  it('未选分类器时隐藏超时行，候选包含普通模型与专用分类器供应商', () => {
    harness.state.classifierModel = null;
    harness.state.classifierTimeoutMs = 4000;
    const html = renderToStaticMarkup(createElement(ClassifierModelPicker));
    expect(html).toContain('data-classifier-picker="true"');
    expect(html).toContain('data-reasoning-controls="false"');
    expect(html).not.toContain('Timeout');
    expect(harness.pickerProps?.emptyLabel).toBe('No classifier model selected');

    const listed = (harness.pickerProps?.providers as ModelProvider[] | undefined) ?? [];
    expect(listed.map((p) => p.id)).toEqual(['api', 'typesafe']);

    const onSelect = harness.pickerProps?.onSelect;
    if (typeof onSelect === 'function') onSelect('api', 'gpt-mini');
    expect(harness.setClassifierModel).toHaveBeenCalledWith({
      providerId: 'api',
      modelId: 'gpt-mini',
    });
  });

  it('已选分类器时展示清除按钮与超时设置行', () => {
    harness.state.classifierModel = { providerId: 'api', modelId: 'gpt-mini' };
    harness.state.classifierTimeoutMs = 5500;
    const html = renderToStaticMarkup(createElement(ClassifierModelPicker));
    expect(html).toContain('Clear');
    expect(html).toContain('Timeout');
    expect(html).toContain('value="5.5"');
    expect(html).not.toContain('Selected model is unavailable');
  });

  it('已选模型失效时提示不可用', () => {
    harness.state.classifierModel = { providerId: 'missing', modelId: 'gone' };
    const html = renderToStaticMarkup(createElement(ClassifierModelPicker));
    expect(html).toContain('Selected model is unavailable');
  });
});
