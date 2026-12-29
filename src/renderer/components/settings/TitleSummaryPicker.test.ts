import type { ModelProvider } from '@shared/types';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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
    toolBatchLabelModel: null as { providerId: string; modelId: string } | null,
    intentPredictionModel: null as { providerId: string; modelId: string } | null,
  },
  setTitleSummaryEnabled: vi.fn(),
  setToolBatchLabelEnabled: vi.fn(),
  setIntentPredictionEnabled: vi.fn(),
  setTitleSummaryModel: vi.fn(),
  setToolBatchLabelModel: vi.fn(),
  setIntentPredictionModel: vi.fn(),
  pickers: [] as Record<string, unknown>[],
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
      toolBatchLabelModel: harness.state.toolBatchLabelModel,
      intentPredictionModel: harness.state.intentPredictionModel,
      setTitleSummaryEnabled: harness.setTitleSummaryEnabled,
      setToolBatchLabelEnabled: harness.setToolBatchLabelEnabled,
      setIntentPredictionEnabled: harness.setIntentPredictionEnabled,
      setTitleSummaryModel: harness.setTitleSummaryModel,
      setToolBatchLabelModel: harness.setToolBatchLabelModel,
      setIntentPredictionModel: harness.setIntentPredictionModel,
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
    harness.pickers.push(props);
    return createElement('i', {
      'data-title-picker': 'true',
      'data-reasoning-controls': String(props.showReasoningControls),
    });
  },
}));

const row = (html: string, id: string) => html.includes(`data-settings-row="${id}"`);

describe('TitleSummaryPicker', () => {
  it('三个功能都是顶层行，模型子行只在各自开关打开时出现', () => {
    harness.pickers = [];
    harness.state.titleSummaryEnabled = true;
    harness.state.toolBatchLabelEnabled = false;
    harness.state.intentPredictionEnabled = true;
    harness.state.titleSummaryModel = null;
    harness.state.toolBatchLabelModel = null;
    harness.state.intentPredictionModel = null;
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    expect(html).not.toContain('Summarization model');
    const title = html.indexOf('Conversation title summary');
    const batch = html.indexOf('Tool batch labels');
    const intent = html.indexOf('Composer intent prediction');
    expect(title).toBeGreaterThanOrEqual(0);
    expect(batch).toBeGreaterThan(title);
    expect(intent).toBeGreaterThan(batch);
    expect(row(html, 'providers.conversation-title-summary')).toBe(true);
    expect(row(html, 'providers.tool-batch-label')).toBe(true);
    expect(row(html, 'providers.composer-intent-prediction')).toBe(true);
    expect(row(html, 'providers.titleSummaryModel')).toBe(true);
    expect(row(html, 'providers.toolBatchLabelModel')).toBe(false);
    expect(row(html, 'providers.intentPredictionModel')).toBe(true);
    expect(harness.pickers).toHaveLength(2);
    expect(html).toContain('data-reasoning-controls="false"');
    expect(harness.pickers[0]?.emptyLabel).toBe('Follows the default model');
    expect(harness.pickers[0]?.showReasoningControls).toBe(false);
  });

  it('三个开关都关闭时不渲染任何模型子行', () => {
    harness.pickers = [];
    harness.state.titleSummaryEnabled = false;
    harness.state.toolBatchLabelEnabled = false;
    harness.state.intentPredictionEnabled = false;
    harness.state.titleSummaryModel = { providerId: 'api', modelId: 'model' };
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    expect(html).not.toContain('data-title-picker="true"');
    expect(row(html, 'providers.titleSummaryModel')).toBe(false);
    expect(row(html, 'providers.toolBatchLabelModel')).toBe(false);
    expect(row(html, 'providers.intentPredictionModel')).toBe(false);
  });

  it('每个功能单独选模型和改回跟随默认', () => {
    harness.pickers = [];
    harness.state.titleSummaryEnabled = true;
    harness.state.toolBatchLabelEnabled = true;
    harness.state.intentPredictionEnabled = true;
    harness.state.titleSummaryModel = { providerId: 'api', modelId: 'model' };
    harness.state.toolBatchLabelModel = { providerId: 'api', modelId: 'model' };
    harness.state.intentPredictionModel = { providerId: 'api', modelId: 'model' };
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    expect(harness.pickers).toHaveLength(3);
    expect(html.match(/Follow default model/g)).toHaveLength(3);
    const select = (index: number, modelId: string) => {
      const onSelect = harness.pickers[index]?.onSelect;
      if (typeof onSelect !== 'function') throw new Error('missing onSelect');
      onSelect('api', modelId);
    };
    select(0, 'title-model');
    select(1, 'batch-model');
    select(2, 'intent-model');
    expect(harness.setTitleSummaryModel).toHaveBeenCalledWith({
      providerId: 'api',
      modelId: 'title-model',
    });
    expect(harness.setToolBatchLabelModel).toHaveBeenCalledWith({
      providerId: 'api',
      modelId: 'batch-model',
    });
    expect(harness.setIntentPredictionModel).toHaveBeenCalledWith({
      providerId: 'api',
      modelId: 'intent-model',
    });
  });

  it('不可用警告只出现在选了不存在模型的功能上', () => {
    harness.pickers = [];
    harness.state.titleSummaryEnabled = true;
    harness.state.toolBatchLabelEnabled = true;
    harness.state.intentPredictionEnabled = false;
    harness.state.titleSummaryModel = { providerId: 'missing', modelId: 'gone' };
    harness.state.toolBatchLabelModel = { providerId: 'api', modelId: 'model' };
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    const warning = 'Selected model is unavailable — falls back to the default model.';
    expect(html.split(warning)).toHaveLength(2);
    const titleAt = html.indexOf('data-settings-row="providers.titleSummaryModel"');
    const batchAt = html.indexOf('data-settings-row="providers.toolBatchLabelModel"');
    const warningAt = html.indexOf(warning);
    expect(warningAt).toBeGreaterThan(titleAt);
    expect(warningAt).toBeLessThan(batchAt);
  });

  it('允许选择 Cursor SDK (Local) 作为标题总结模型，但仍排除 agy cli', () => {
    harness.pickers = [];
    harness.state.titleSummaryEnabled = true;
    harness.state.toolBatchLabelEnabled = false;
    harness.state.intentPredictionEnabled = false;
    harness.state.titleSummaryModel = { providerId: 'cursor-local', modelId: 'composer-2.5' };
    const html = renderToStaticMarkup(createElement(TitleSummaryPicker));
    const listed = (harness.pickers[0]?.providers as ModelProvider[] | undefined) ?? [];
    expect(listed.map((p) => p.id)).toEqual(['api', 'cursor-local']);
    expect(harness.pickers[0]?.providerId).toBe('cursor-local');
    expect(harness.pickers[0]?.modelId).toBe('composer-2.5');
    expect(html).not.toContain('Selected model is unavailable');
  });

  it('改回跟随默认时只清自己的模型', async () => {
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    harness.setTitleSummaryModel.mockClear();
    harness.setToolBatchLabelModel.mockClear();
    harness.setIntentPredictionModel.mockClear();
    harness.pickers = [];
    harness.state.titleSummaryEnabled = true;
    harness.state.toolBatchLabelEnabled = true;
    harness.state.intentPredictionEnabled = true;
    harness.state.titleSummaryModel = { providerId: 'api', modelId: 'model' };
    harness.state.toolBatchLabelModel = { providerId: 'api', modelId: 'model' };
    harness.state.intentPredictionModel = { providerId: 'api', modelId: 'model' };
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('missing root');
    const root: Root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(TitleSummaryPicker));
      });
      const resets = [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Follow default model'
      );
      expect(resets).toHaveLength(3);
      await act(async () => {
        resets[1]?.click();
      });
      expect(harness.setToolBatchLabelModel).toHaveBeenCalledWith(null);
      expect(harness.setTitleSummaryModel).not.toHaveBeenCalled();
      expect(harness.setIntentPredictionModel).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        root.unmount();
      });
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
      });
      vi.unstubAllGlobals();
    }
  });
});
