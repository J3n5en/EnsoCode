import { type ProviderDefinition, STATIC_PROVIDER_DEFINITIONS } from '@shared/providerCatalog';
import { describe, expect, it } from 'vitest';
import {
  orderProviderSetupDefinitions,
  PRIMARY_PROVIDER_SETUP_IDS,
  partitionProviderSetupCatalog,
  resolveProviderSetupMethod,
  resolveProviderSetupTarget,
} from './providerSetupWorkspaceModel';

const customDef: ProviderDefinition = {
  id: '__custom',
  label: 'Custom',
  defaultApi: 'openai-completions',
  supportsApiKey: true,
};

const anthropicDef: ProviderDefinition = {
  id: 'anthropic',
  label: 'Anthropic',
  oauthProviderId: 'anthropic',
  defaultApi: 'anthropic-messages',
  defaultBaseUrl: 'https://api.anthropic.com',
  supportsApiKey: true,
};

const openaiDef: ProviderDefinition = {
  id: 'openai',
  label: 'OpenAI',
  oauthProviderId: 'openai-codex',
  defaultApi: 'openai-responses',
  defaultBaseUrl: 'https://api.openai.com/v1',
  supportsApiKey: true,
};

const deepseekDef: ProviderDefinition = {
  id: 'deepseek',
  label: 'DeepSeek',
  defaultApi: 'openai-completions',
  defaultBaseUrl: 'https://api.deepseek.com',
  supportsApiKey: true,
};

const ultraDef: ProviderDefinition = {
  id: 'google-ai-ultra',
  label: 'Google AI Ultra',
  oauthProviderId: 'google-ai-ultra',
  supportsApiKey: false,
};

const moonshotDef: ProviderDefinition = {
  id: 'moonshot',
  label: 'Moonshot',
  defaultApi: 'openai-completions',
  defaultBaseUrl: 'https://api.moonshot.ai/v1',
  supportsApiKey: true,
};

const catalog: readonly ProviderDefinition[] = [
  moonshotDef,
  deepseekDef,
  openaiDef,
  ultraDef,
  customDef,
  anthropicDef,
];

const zhMap: Record<string, string> = {
  Custom: '自定义',
  Subscription: '订阅',
  'API Key': 'API 密钥',
  'Local CLI': '本地命令行',
  'agy cli (experimental)': 'agy cli（实验）',
};
const translate = (label: string) => zhMap[label] ?? label;

describe('PRIMARY_PROVIDER_SETUP_IDS', () => {
  it('puts Custom (__custom) first with 8 curated primary slots', () => {
    expect(PRIMARY_PROVIDER_SETUP_IDS).toEqual([
      '__custom',
      'anthropic',
      'openai',
      'cursor',
      'google',
      'xai',
      'deepseek',
      'openrouter',
    ]);
  });
});

describe('orderProviderSetupDefinitions', () => {
  it('places __custom first, followed by primary IDs in curated order, then remaining in catalog order', () => {
    expect(orderProviderSetupDefinitions(catalog).map((d) => d.id)).toEqual([
      '__custom',
      'anthropic',
      'openai',
      'deepseek',
      'moonshot',
      'google-ai-ultra',
    ]);
  });
});

describe('partitionProviderSetupCatalog', () => {
  it('partitions full static catalog into 8 primary slots (__custom first) and remaining more slots with Agy', () => {
    const result = partitionProviderSetupCatalog(STATIC_PROVIDER_DEFINITIONS, '   ', translate);
    expect(result.matches).toBeNull();
    expect(result.showAgyInMore).toBe(true);
    expect(result.primary.map((d) => d.id)).toEqual([...PRIMARY_PROVIDER_SETUP_IDS]);
    expect(result.more.map((d) => d.id)).toContain('typesafe');
    expect(result.more.map((d) => d.id)).toContain('moonshot');
  });

  it('partitions smaller mixed catalogs cleanly without promoting non-primary entries into primary', () => {
    const result = partitionProviderSetupCatalog(catalog, '', translate);
    expect(result).toEqual({
      primary: [customDef, anthropicDef, openaiDef, deepseekDef],
      more: [moonshotDef, ultraDef],
      showAgyInMore: true,
      matches: null,
    });
  });

  it('falls back to up to 8 entries when no curated primary IDs exist in the catalog', () => {
    const result = partitionProviderSetupCatalog([moonshotDef, ultraDef], '', translate);
    expect(result).toEqual({
      primary: [moonshotDef, ultraDef],
      more: [],
      showAgyInMore: true,
      matches: null,
    });
  });

  it('matches across all definitions and Agy CLI when query is non-empty', () => {
    const byCodex = partitionProviderSetupCatalog(catalog, '  codex ', translate);
    expect(byCodex.primary).toEqual([]);
    expect(byCodex.more).toEqual([]);
    expect(byCodex.showAgyInMore).toBe(false);
    expect(byCodex.matches).toEqual({ definitions: [openaiDef], showAgy: false });

    expect(
      partitionProviderSetupCatalog(catalog, '自定义', translate).matches?.definitions.map(
        (d) => d.id
      )
    ).toEqual(['__custom']);

    expect(
      partitionProviderSetupCatalog(catalog, '订阅', translate).matches?.definitions.map(
        (d) => d.id
      )
    ).toEqual(['anthropic', 'openai', 'google-ai-ultra']);

    expect(
      partitionProviderSetupCatalog(catalog, 'api key', translate).matches?.definitions.map(
        (d) => d.id
      )
    ).toEqual(['__custom', 'anthropic', 'openai', 'deepseek', 'moonshot']);

    expect(partitionProviderSetupCatalog(catalog, 'agy cli', translate).matches).toEqual({
      definitions: [],
      showAgy: true,
    });

    expect(partitionProviderSetupCatalog(catalog, '本地命令行', translate).matches).toEqual({
      definitions: [],
      showAgy: true,
    });

    expect(partitionProviderSetupCatalog(catalog, 'unknown-vendor', translate).matches).toEqual({
      definitions: [],
      showAgy: false,
    });
  });
});

describe('resolveProviderSetupTarget', () => {
  it('keeps current target when still valid', () => {
    expect(
      resolveProviderSetupTarget({ kind: 'definition', id: 'deepseek' }, [customDef, deepseekDef])
    ).toEqual({ kind: 'definition', id: 'deepseek' });
    expect(resolveProviderSetupTarget({ kind: 'agy' }, [customDef])).toEqual({ kind: 'agy' });
  });

  it('falls back to first definition, then agy, then null when agy is disallowed', () => {
    expect(
      resolveProviderSetupTarget({ kind: 'definition', id: 'missing' }, [customDef, openaiDef])
    ).toEqual({ kind: 'definition', id: '__custom' });

    expect(resolveProviderSetupTarget(null, [customDef, openaiDef])).toEqual({
      kind: 'definition',
      id: '__custom',
    });

    expect(resolveProviderSetupTarget({ kind: 'definition', id: 'openai' }, [])).toEqual({
      kind: 'agy',
    });

    expect(resolveProviderSetupTarget({ kind: 'agy' }, [openaiDef], { allowAgy: false })).toEqual({
      kind: 'definition',
      id: 'openai',
    });

    expect(resolveProviderSetupTarget(null, [], { allowAgy: false })).toBeNull();
  });
});

describe('resolveProviderSetupMethod', () => {
  it('respects preferred method when supported by definition', () => {
    expect(resolveProviderSetupMethod(openaiDef, 'api-key')).toBe('api-key');
    expect(resolveProviderSetupMethod(openaiDef, 'oauth')).toBe('oauth');
  });

  it('defaults to oauth before api-key on dual-method definitions', () => {
    expect(resolveProviderSetupMethod(openaiDef, null)).toBe('oauth');
  });

  it('falls back to the only available method when preferred is unsupported', () => {
    expect(resolveProviderSetupMethod(deepseekDef, 'oauth')).toBe('api-key');
    expect(resolveProviderSetupMethod(ultraDef, 'api-key')).toBe('oauth');
  });

  it('returns null when a definition exposes no setup method', () => {
    expect(
      resolveProviderSetupMethod({ id: 'none', label: 'None', supportsApiKey: false }, 'api-key')
    ).toBeNull();
  });
});
