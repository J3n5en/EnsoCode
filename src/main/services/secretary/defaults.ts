import type { DefaultModelRef } from '@shared/defaultModel';
import type { SessionThinkingLevel } from '@shared/types/agent';
import { APPROVAL_MODES, SESSION_THINKING_LEVELS } from '@shared/types/agentConstants';
import {
  asModelRef,
  providersFromSettings,
  readSettingsState,
  virtualModelsFromSettings,
} from '../agentHost';
import { type MainSessionDefaultsResult, mainSessionDefaults } from './sessionFactory';

type ScopedSource = {
  id?: string;
  groupId?: string;
  defaultModel?: DefaultModelRef;
  defaultReasoningEnabled?: boolean;
  defaultThinkingLevel?: SessionThinkingLevel;
};

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function scopedSource(value: unknown): ScopedSource {
  const entry = record(value);
  if (!entry) return {};
  const defaultModel = asModelRef(entry.defaultModel);
  const thinkingLevel = SESSION_THINKING_LEVELS.find(
    (level) => level === entry.defaultThinkingLevel
  );
  return {
    ...(typeof entry.id === 'string' ? { id: entry.id } : {}),
    ...(typeof entry.groupId === 'string' ? { groupId: entry.groupId } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(typeof entry.defaultReasoningEnabled === 'boolean'
      ? { defaultReasoningEnabled: entry.defaultReasoningEnabled }
      : {}),
    ...(thinkingLevel ? { defaultThinkingLevel: thinkingLevel } : {}),
  };
}

/** 上次记过日志的报错；同一个不可用原因只记一次，恢复后清掉 */
let loggedUnavailable: string | null = null;

function logDefaultsTransition(result: MainSessionDefaultsResult): void {
  if (result.ok) {
    if (loggedUnavailable !== null) console.info('[default-model] main: usable again');
    loggedUnavailable = null;
    return;
  }
  if (result.error === loggedUnavailable) return;
  loggedUnavailable = result.error;
  console.warn(`[default-model] main: ${result.error}`);
}

/** Main 建会话（秘书派活）的默认值：与 renderer 的 newConversation 同口径 */
export function mainSessionDefaultsFor(
  projectId: string,
  authenticatedAccountKeys: ReadonlySet<string>,
  model?: DefaultModelRef,
  presetId?: string
): MainSessionDefaultsResult {
  const state = readSettingsState() ?? {};
  const projects = Array.isArray(state.projects) ? state.projects : [];
  const groups = Array.isArray(state.projectGroups) ? state.projectGroups : [];
  const presets = Array.isArray(state.presets) ? state.presets : [];
  const thinkingLevel = SESSION_THINKING_LEVELS.find(
    (level) => level === state.defaultThinkingLevel
  );
  const lastApprovalMode = APPROVAL_MODES.find((mode) => mode === state.lastApprovalMode);
  const result = mainSessionDefaults({
    project: projects.map(scopedSource).find((entry) => entry.id === projectId) ?? null,
    groups: groups
      .map(scopedSource)
      .flatMap((entry) => (entry.id ? [{ ...entry, id: entry.id }] : [])),
    defaultModel: asModelRef(state.defaultModel),
    ...(typeof state.defaultReasoningEnabled === 'boolean'
      ? { defaultReasoningEnabled: state.defaultReasoningEnabled }
      : {}),
    ...(thinkingLevel ? { defaultThinkingLevel: thinkingLevel } : {}),
    providers: providersFromSettings(),
    credentials: {
      oauthCredentials: { status: 'ready', authenticatedAccountKeys },
    },
    virtualModels: virtualModelsFromSettings(),
    approvalReviewer: asModelRef(state.approvalReviewer),
    lastApprovalMode: lastApprovalMode ?? null,
    defaultPresetId: typeof state.defaultPresetId === 'string' ? state.defaultPresetId : 'default',
    presets: presets
      .map((preset) => record(preset))
      .flatMap((preset) => (typeof preset?.id === 'string' ? [{ id: preset.id }] : [])),
    ...(model ? { model } : {}),
    ...(presetId ? { presetId } : {}),
  });
  logDefaultsTransition(result);
  return result;
}

export interface SecretaryModelCatalog {
  providers: Array<{ providerId: string; providerName: string; models: string[] }>;
  virtualModels: Array<{ providerId: 'enso-virtual'; modelId: string; name: string }>;
  projectDefaults: Array<{
    projectId: string;
    providerId?: string;
    modelId?: string;
    thinkingLevel?: string;
    error?: string;
  }>;
}

/** 列出当前可用的真实模型、虚拟模型与各可见项目的默认解析模型 */
export async function listSecretaryModels(
  visibleProjectIds: readonly string[]
): Promise<SecretaryModelCatalog> {
  const { readStoredOauthCredentialKeys } = await import('../oauthProviders');
  const { modelUsability } = await import('@shared/defaultModel');
  const { VIRTUAL_PROVIDER_ID } = await import('@shared/virtualModels');
  const { resolveModelSelection } = await import('../agentHost');
  let keys: ReadonlySet<string>;
  try {
    keys = await readStoredOauthCredentialKeys();
  } catch {
    keys = new Set();
  }
  const providers = providersFromSettings();
  const virtualModels = virtualModelsFromSettings();
  const credentials = {
    oauthCredentials: { status: 'ready' as const, authenticatedAccountKeys: keys },
  };
  const usableProviders = providers
    .map((provider) => {
      const models = provider.models
        .filter(
          (model) =>
            model.enabled !== false &&
            modelUsability(
              { providerId: provider.id, modelId: model.id },
              providers,
              credentials
            ) === 'usable'
        )
        .map((model) => model.id);
      return models.length > 0
        ? { providerId: provider.id, providerName: provider.name, models }
        : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const usableVirtual = virtualModels
    .filter(
      (entry) =>
        entry.enabled &&
        resolveModelSelection(VIRTUAL_PROVIDER_ID, entry.id, keys, { allowVirtual: true }).ok
    )
    .map((entry) => ({
      providerId: VIRTUAL_PROVIDER_ID as 'enso-virtual',
      modelId: entry.id,
      name: entry.name,
    }));

  const projectDefaults = visibleProjectIds.map((projectId) => {
    const resolved = mainSessionDefaultsFor(projectId, keys);
    if (!resolved.ok) return { projectId, error: resolved.error };
    return {
      projectId,
      providerId: resolved.value.providerId,
      modelId: resolved.value.modelId,
      thinkingLevel: resolved.value.thinkingLevel,
    };
  });

  return { providers: usableProviders, virtualModels: usableVirtual, projectDefaults };
}

export interface SecretaryPresetItem {
  id: string;
  name: string;
  description?: string;
  isDefault: boolean;
}

/** 列出当前配置中的预设（含默认标记） */
export function listSecretaryPresets(): SecretaryPresetItem[] {
  const state = readSettingsState() ?? {};
  const defaultPresetId =
    typeof state.defaultPresetId === 'string' ? state.defaultPresetId : 'default';
  const raw = Array.isArray(state.presets) ? state.presets : [];
  const items: SecretaryPresetItem[] = [];
  for (const entry of raw) {
    const rec = record(entry);
    const id = typeof rec?.id === 'string' ? rec.id.trim() : '';
    if (!id) continue;
    const name = typeof rec?.name === 'string' && rec.name.trim() ? rec.name.trim() : id;
    const description =
      typeof rec?.description === 'string' && rec.description.trim()
        ? rec.description.trim().slice(0, 200)
        : undefined;
    items.push({
      id,
      name,
      ...(description ? { description } : {}),
      isDefault: id === defaultPresetId,
    });
  }
  return items;
}
