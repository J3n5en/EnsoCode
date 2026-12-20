import { isClassifierOnlyProvider } from '@shared/providerCatalog';
import { useMemo } from 'react';
import { useSettingsStore } from '@/stores/settings';
import { useOneShotProviders, useUsableClassifierProviders } from './useProviders';

/** 全局分类器可用：已选且对应的供应商与模型当前可用（兼容普通模型与专用分类器供应商）。 */
export function useClassifierModelReady(): boolean {
  const model = useSettingsStore((state) => state.classifierModel);
  const chatProviders = useOneShotProviders();
  const classifierProviders = useUsableClassifierProviders();
  return useMemo(() => {
    if (!model) return false;
    const candidates = [...chatProviders, ...classifierProviders.filter(isClassifierOnlyProvider)];
    const provider = candidates.find((entry) => entry.id === model.providerId);
    return Boolean(
      provider?.models.some((entry) => entry.id === model.modelId && entry.enabled !== false)
    );
  }, [chatProviders, classifierProviders, model]);
}
