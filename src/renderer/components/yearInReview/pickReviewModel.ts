import { yearModelName } from '@shared/yearInReview/aggregate';

export interface ReviewModelRef {
  providerId: string;
  modelId: string;
}

/**
 * 写故事用哪个模型：手选 > 平时的默认模型 > 今年用得多的 > 随便一个能用的。
 * 用量按模型名合并，分不清出自哪个服务商；同名模型常有好几家，默认模型才是确定在用的那个。
 */
export function pickReviewModel(
  providers: ReadonlyArray<{ id: string; models: ReadonlyArray<{ id: string }> }>,
  preferred: ReadonlyArray<ReviewModelRef | null | undefined>,
  byModel: ReadonlyArray<{ model: string }> = []
): ReviewModelRef | null {
  for (const ref of preferred) {
    const provider = ref && providers.find((p) => p.id === ref.providerId);
    if (ref && provider?.models.some((m) => m.id === ref.modelId)) {
      return { providerId: ref.providerId, modelId: ref.modelId };
    }
  }
  for (const row of byModel) {
    for (const p of providers) {
      const model = p.models.find((m) => yearModelName(m.id) === row.model);
      if (model) return { providerId: p.id, modelId: model.id };
    }
  }
  const any = providers.find((p) => p.models.length > 0);
  return any ? { providerId: any.id, modelId: any.models[0].id } : null;
}
