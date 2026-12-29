import { describe, expect, it } from 'vitest';
import {
  botAssistantModelCandidates,
  intentPredictionModelCandidates,
  sessionRecapModelCandidates,
  titleModelCandidates,
  toolBatchLabelModelCandidates,
} from './titleSummary';

const state = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  titleSummaryEnabled: true,
  titleSummaryModel: { providerId: 'title-p', modelId: 'title-m' },
  defaultModel: { providerId: 'default-p', modelId: 'default-m' },
  ...over,
});

describe('titleModelCandidates：标题模型 → 全局默认 → 会话模型的回退链', () => {
  it('独立标题模型排在全局默认之前', () => {
    expect(titleModelCandidates(state())).toEqual([
      { providerId: 'title-p', modelId: 'title-m' },
      { providerId: 'default-p', modelId: 'default-m' },
    ]);
  });

  it('未选独立模型（null）时只剩全局默认', () => {
    expect(titleModelCandidates(state({ titleSummaryModel: null }))).toEqual([
      { providerId: 'default-p', modelId: 'default-m' },
    ]);
  });

  it('标题模型与全局默认相同则去重，不重复尝试', () => {
    expect(
      titleModelCandidates(
        state({ titleSummaryModel: { providerId: 'default-p', modelId: 'default-m' } })
      )
    ).toEqual([{ providerId: 'default-p', modelId: 'default-m' }]);
  });

  it('两者都没有时返回空数组（本次静默跳过）', () => {
    expect(titleModelCandidates(state({ titleSummaryModel: null, defaultModel: null }))).toEqual(
      []
    );
  });

  // settings.json 是用户机器上的真实文件，可能被手改坏
  it('字段形状坏掉（缺 modelId / 非对象 / 非字符串）时逐项跳过不崩', () => {
    expect(
      titleModelCandidates(
        state({
          titleSummaryModel: { providerId: 'p' },
          defaultModel: 'broken',
        })
      )
    ).toEqual([]);
    expect(
      titleModelCandidates(
        state({
          titleSummaryModel: { providerId: 42, modelId: 'm' },
          defaultModel: { providerId: 'default-p', modelId: 'default-m' },
        })
      )
    ).toEqual([{ providerId: 'default-p', modelId: 'default-m' }]);
  });

  it('整个 state 缺失时返回空数组', () => {
    expect(titleModelCandidates(undefined)).toEqual([]);
  });

  // 真实场景：用户从不设全局默认模型，只在会话里直接选模型——前两级全空，
  // 必须能兑底到当前会话正在用的模型，否则功能对这类用户永远不生效
  it('标题模型与全局默认都未设时，回退到传入的会话模型', () => {
    expect(
      titleModelCandidates(state({ titleSummaryModel: null, defaultModel: null }), {
        providerId: 'session-p',
        modelId: 'session-m',
      })
    ).toEqual([{ providerId: 'session-p', modelId: 'session-m' }]);
  });

  it('会话模型排在链尾，与前两级重复时去重', () => {
    expect(
      titleModelCandidates(state(), { providerId: 'session-p', modelId: 'session-m' })
    ).toEqual([
      { providerId: 'title-p', modelId: 'title-m' },
      { providerId: 'default-p', modelId: 'default-m' },
      { providerId: 'session-p', modelId: 'session-m' },
    ]);
    expect(titleModelCandidates(state(), { providerId: 'title-p', modelId: 'title-m' })).toEqual([
      { providerId: 'title-p', modelId: 'title-m' },
      { providerId: 'default-p', modelId: 'default-m' },
    ]);
  });

  it('会话模型形状坏掉（渲染层不可信）时忽略不崩', () => {
    expect(
      titleModelCandidates(state({ titleSummaryModel: null, defaultModel: null }), {
        providerId: '',
        modelId: 'm',
      } as never)
    ).toEqual([]);
  });
});

describe('botAssistantModelCandidates：Bot 助理模型 → 全局默认', () => {
  it('配置了助理模型时排在默认模型之前，不走标题模型', () => {
    expect(
      botAssistantModelCandidates(state({ botAssistantModel: { providerId: 'a', modelId: 'b' } }))
    ).toEqual([
      { providerId: 'a', modelId: 'b' },
      { providerId: 'default-p', modelId: 'default-m' },
    ]);
  });
  it('未配置或配置坏掉时只用默认模型，且去重', () => {
    expect(botAssistantModelCandidates(state({ botAssistantModel: { providerId: 1 } }))).toEqual([
      { providerId: 'default-p', modelId: 'default-m' },
    ]);
    expect(
      botAssistantModelCandidates(
        state({ botAssistantModel: { providerId: 'default-p', modelId: 'default-m' } })
      )
    ).toEqual([{ providerId: 'default-p', modelId: 'default-m' }]);
  });
});

describe('sessionRecapModelCandidates：复用标题总结模型候选链', () => {
  it('按 独立标题模型 → 全局默认 → 会话模型 顺序返回并去重', () => {
    expect(
      sessionRecapModelCandidates(state(), { providerId: 'session-p', modelId: 'session-m' })
    ).toEqual([
      { providerId: 'title-p', modelId: 'title-m' },
      { providerId: 'default-p', modelId: 'default-m' },
      { providerId: 'session-p', modelId: 'session-m' },
    ]);
    expect(
      sessionRecapModelCandidates(state({ titleSummaryModel: null, defaultModel: null }), {
        providerId: 'session-p',
        modelId: 'session-m',
      })
    ).toEqual([{ providerId: 'session-p', modelId: 'session-m' }]);
  });
});

describe('功能各自的模型候选链', () => {
  const shared = {
    titleSummaryModel: { providerId: 'title-p', modelId: 'title-m' },
    defaultModel: { providerId: 'default-p', modelId: 'default-m' },
  };
  const session = { providerId: 'session-p', modelId: 'session-m' };

  it('工具批次标签用自己的模型，不读 titleSummaryModel', () => {
    expect(
      toolBatchLabelModelCandidates(
        {
          ...shared,
          toolBatchLabelModel: { providerId: 'batch-p', modelId: 'batch-m' },
        },
        session
      )
    ).toEqual([
      { providerId: 'batch-p', modelId: 'batch-m' },
      { providerId: 'default-p', modelId: 'default-m' },
      session,
    ]);
    expect(
      toolBatchLabelModelCandidates({ ...shared, toolBatchLabelModel: null }, session)
    ).toEqual([{ providerId: 'default-p', modelId: 'default-m' }, session]);
  });

  it('意图预测用自己的模型，不读 titleSummaryModel', () => {
    expect(
      intentPredictionModelCandidates(
        {
          ...shared,
          intentPredictionModel: { providerId: 'intent-p', modelId: 'intent-m' },
        },
        session
      )
    ).toEqual([
      { providerId: 'intent-p', modelId: 'intent-m' },
      { providerId: 'default-p', modelId: 'default-m' },
      session,
    ]);
    expect(
      intentPredictionModelCandidates({ ...shared, intentPredictionModel: null }, session)
    ).toEqual([{ providerId: 'default-p', modelId: 'default-m' }, session]);
  });

  it('自己的模型与默认或会话模型相同则去重，坏值跳过', () => {
    expect(
      toolBatchLabelModelCandidates({
        ...shared,
        toolBatchLabelModel: { providerId: 'default-p', modelId: 'default-m' },
      })
    ).toEqual([{ providerId: 'default-p', modelId: 'default-m' }]);
    expect(
      intentPredictionModelCandidates({
        ...shared,
        intentPredictionModel: { providerId: 'intent-p' },
        defaultModel: null,
      })
    ).toEqual([]);
  });
});
