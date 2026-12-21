import type { ModelProvider } from '@shared/types';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TitleSummaryPicker } from './TitleSummaryPicker';

const providers: ModelProvider[] = [
  {
    id: 'api',
    name: 'API entry',
    api: 'openai-completions',
    apiKey: 'secret',
    baseUrl: 'https://example.test/v1',
    enabled: true,
    models: [{ id: 'model', label: 'Chosen model' }],
  },
  {
    id: 'cursor-local',
    name: 'Cursor',
    api: 'cursor-sdk',
    apiKey: 'crsr_secret',
    baseUrl: 'https://api.cursor.com',
    enabled: true,
    models: [{ id: 'composer-2.5', label: 'Composer 2.5' }],
  },
  {
    id: 'agy-cli',
    name: 'agy cli',
    api: 'openai-completions',
    apiKey: '',
    baseUrl: '',
    enabled: true,
    models: [{ id: 'default', label: 'Default' }],
  },
];

const harness = vi.hoisted(() => ({
  state: {
    titleSummaryEnabled: true,
    toolBatchLabelEnabled: false,
    intentPredictionEnabled: false,
    titleSummaryModel: null as { providerId: string; modelId: string } | null,
  },
  setTitleSummaryEnabled: vi.fn(),
  setToolBatchLabelEnabled: vi.fn(),
  setIntentPredictionEnabled: vi.fn(),
  setTitleSummaryModel: vi.fn(),
  pickerProps: null as Record<string, unknown> | null,
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      providers,
      titleSummaryEnabled: harness.state.titleSummaryEnabled,
      toolBatchLabelEnabled: harness.state.toolBatchLabelEnabled,
      intentPredictionEnabled: harness.state.intentPredictionEnabled,
      titleSummaryModel: harness.state.titleSummaryModel,
      setTitleSummaryEnabled: harness.setTitleSummaryEnabled,
      setToolBatchLabelEnabled: harness.setToolBatchLabelEnabled,
      setIntentPredictionEnabled: harness.setIntentPredictionEnabled,
      setTitleSummaryModel: harness.setTitleSummaryModel,
    }),
}));

vi.mock('@/stores/oauthCredentials', () => ({
  useOauthCredentialStore: (
    selector: (state: {
      snapshot: {
        revision: number;
        availability: { status: 'ready'; authenticatedAccountKeys: ReadonlySet<string> };
      };
    }) => unknown
  ) =>
    selector({
      snapshot: {
        revision: 1,
        availability: { status: 'ready', authenticatedAccountKeys: new Set() },
      },
    }),
  usableProvidersForOauthSnapshot: (entries: ModelProvider[]) => entries,
}));

vi.mock('@/components/chat/ModelPicker', () => ({
  MODEL_PICKER_FORM_TRIGGER_CLASS: 'form-trigger',
  ModelPicker: (props: Record<string, unknown>) => {
    harness.pickerProps = props;
    return createElement('i', {
      'data-title-picker': 'true',
      'data-reasoning-controls': String(props.showReasoningControls),
    });
  },
}));

describe('TitleSummaryPicker', () => {
  it('开启时展示模型选择（无 reasoning 控件），未选独立模型时提示跟随全局默认', () => {
    harness.state.titleSummaryEnabled = true;
    harness.state.titleSummaryModel = null;
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    expect(html).toContain('data-title-picker="true"');
    // 标题总结不需要推理档位：必须显式关掉级联菜单里的 reasoning 控件
    expect(html).toContain('data-reasoning-controls="false"');
    expect(harness.pickerProps?.emptyLabel).toBe('Follows the default model');

    const onSelect = harness.pickerProps?.onSelect;
    if (typeof onSelect === 'function') onSelect('api', 'model');
    expect(harness.setTitleSummaryModel).toHaveBeenCalledWith({
      providerId: 'api',
      modelId: 'model',
    });
  });

  it('已选独立模型时展示模型名与「跟随默认」重置入口', () => {
    harness.state.titleSummaryEnabled = true;
    harness.state.titleSummaryModel = { providerId: 'api', modelId: 'model' };
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    expect(harness.pickerProps?.modelId).toBe('model');
    expect(harness.pickerProps?.providerId).toBe('api');
    expect(html).toContain('Follow default model');
  });

  it('三个开关都关闭时模型行仍渲染但置灰', () => {
    harness.state.titleSummaryEnabled = false;
    harness.state.toolBatchLabelEnabled = false;
    harness.state.intentPredictionEnabled = false;
    harness.state.titleSummaryModel = null;
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    expect(html).toContain('data-title-picker="true"');
    expect(harness.pickerProps?.disabled).toBe(true);
  });

  it('仅开启工具批次标签或意图预测时仍启用共享模型选择行', () => {
    harness.state.titleSummaryEnabled = false;
    harness.state.toolBatchLabelEnabled = true;
    harness.state.intentPredictionEnabled = false;
    harness.state.titleSummaryModel = null;
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    expect(html).toContain('Tool batch labels');
    expect(html).toContain('data-title-picker="true"');
    expect(harness.pickerProps?.disabled).toBe(false);

    harness.state.toolBatchLabelEnabled = false;
    harness.state.intentPredictionEnabled = true;
    const htmlIntent = renderToStaticMarkup(createElement(TitleSummaryPicker));
    expect(htmlIntent).toContain('Composer intent prediction');
    expect(harness.pickerProps?.disabled).toBe(false);
  });

  it('总结模型排在会话标题总结、工具批次标签和输入框意图预测之前', () => {
    harness.state.titleSummaryEnabled = true;
    harness.state.toolBatchLabelEnabled = true;
    harness.state.intentPredictionEnabled = true;
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    const model = html.indexOf('Summarization model');
    const title = html.indexOf('Conversation title summary');
    const batch = html.indexOf('Tool batch labels');
    const intent = html.indexOf('Composer intent prediction');
    expect(model).toBeGreaterThanOrEqual(0);
    expect(title).toBeGreaterThan(model);
    expect(batch).toBeGreaterThan(title);
    expect(intent).toBeGreaterThan(batch);
  });

  it('允许选择 Cursor SDK (Local) 作为标题总结模型，但仍排除 agy cli', () => {
    harness.state.titleSummaryEnabled = true;
    harness.state.titleSummaryModel = { providerId: 'cursor-local', modelId: 'composer-2.5' };
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    const listed = (harness.pickerProps?.providers as ModelProvider[] | undefined) ?? [];
    expect(listed.map((p) => p.id)).toEqual(['api', 'cursor-local']);
    expect(harness.pickerProps?.providerId).toBe('cursor-local');
    expect(harness.pickerProps?.modelId).toBe('composer-2.5');
    expect(html).not.toContain('Selected model is unavailable');
  });
});
