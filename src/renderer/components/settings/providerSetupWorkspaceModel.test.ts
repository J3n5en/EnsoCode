import type { ProviderDefinition } from '@shared/providerCatalog';
import { describe, expect, it } from 'vitest';
import {
  countProviderSetupFilters,
  filterProviderSetupCatalog,
  resolveProviderSetupMethod,
  resolveProviderSetupTarget,
} from './providerSetupWorkspaceModel';

const customDef: ProviderDefinition = {
  id: '__custom',
  label: 'Custom',
  defaultApi: 'openai-completions',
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

const catalog: readonly ProviderDefinition[] = [customDef, openaiDef, deepseekDef, ultraDef];

const zhMap: Record<string, string> = {
  Custom: '自定义',
  Subscription: '订阅',
  'API Key': 'API 密钥',
  'Local CLI': '本地命令行',
  'agy cli (experimental)': 'agy cli（实验）',
};
const translate = (label: string) => zhMap[label] ?? label;

describe('countProviderSetupFilters', () => {
  it('counts all, oauth, api-key, and local cli across mixed definitions', () => {
    expect(countProviderSetupFilters(catalog)).toEqual({
      all: 5,
      oauth: 2,
      'api-key': 3,
      cli: 1,
    });
  });

  it('still counts Agy CLI when definitions are empty', () => {
    expect(countProviderSetupFilters([])).toEqual({
      all: 1,
      oauth: 0,
      'api-key': 0,
      cli: 1,
    });
  });
});

describe('filterProviderSetupCatalog', () => {
  it('filters by category accurately', () => {
    expect(filterProviderSetupCatalog(catalog, '', 'all', translate)).toEqual({
      definitions: [customDef, openaiDef, deepseekDef, ultraDef],
      showAgy: true,
    });
    expect(filterProviderSetupCatalog(catalog, '', 'oauth', translate)).toEqual({
      definitions: [openaiDef, ultraDef],
      showAgy: false,
    });
    expect(filterProviderSetupCatalog(catalog, '', 'api-key', translate)).toEqual({
      definitions: [customDef, openaiDef, deepseekDef],
      showAgy: false,
    });
    expect(filterProviderSetupCatalog(catalog, '', 'cli', translate)).toEqual({
      definitions: [],
      showAgy: true,
    });
  });

  it('matches id, oauthProviderId, raw label, translated label, method labels, and agy cli', () => {
    expect(
      filterProviderSetupCatalog(catalog, '  codex ', 'all', translate).definitions.map((d) => d.id)
    ).toEqual(['openai']);
    expect(
      filterProviderSetupCatalog(catalog, '自定义', 'all', translate).definitions.map((d) => d.id)
    ).toEqual(['__custom']);
    expect(
      filterProviderSetupCatalog(catalog, 'deepseek', 'all', translate).definitions.map((d) => d.id)
    ).toEqual(['deepseek']);
    expect(
      filterProviderSetupCatalog(catalog, '订阅', 'all', translate).definitions.map((d) => d.id)
    ).toEqual(['openai', 'google-ai-ultra']);
    expect(
      filterProviderSetupCatalog(catalog, 'api key', 'all', translate).definitions.map((d) => d.id)
    ).toEqual(['__custom', 'openai', 'deepseek']);
    expect(filterProviderSetupCatalog(catalog, 'agy cli', 'all', translate)).toEqual({
      definitions: [],
      showAgy: true,
    });
    expect(filterProviderSetupCatalog(catalog, '本地命令行', 'all', translate)).toEqual({
      definitions: [],
      showAgy: true,
    });
  });

  it('intersects filter and query cleanly', () => {
    expect(filterProviderSetupCatalog(catalog, 'agy', 'oauth', translate)).toEqual({
      definitions: [],
      showAgy: false,
    });
    expect(filterProviderSetupCatalog(catalog, 'deepseek', 'oauth', translate)).toEqual({
      definitions: [],
      showAgy: false,
    });
    expect(filterProviderSetupCatalog(catalog, 'unknown-vendor', 'all', translate)).toEqual({
      definitions: [],
      showAgy: false,
    });
  });
});

describe('resolveProviderSetupTarget', () => {
  it('keeps current definition target when still present in filtered list', () => {
    expect(
      resolveProviderSetupTarget(
        { kind: 'definition', id: 'deepseek' },
        { definitions: [openaiDef, deepseekDef], showAgy: true }
      )
    ).toEqual({ kind: 'definition', id: 'deepseek' });
  });

  it('keeps agy target when showAgy remains true', () => {
    expect(
      resolveProviderSetupTarget({ kind: 'agy' }, { definitions: [openaiDef], showAgy: true })
    ).toEqual({ kind: 'agy' });
  });

  it('falls back to first definition, then agy, then null', () => {
    expect(
      resolveProviderSetupTarget(
        { kind: 'definition', id: 'missing' },
        { definitions: [openaiDef, deepseekDef], showAgy: true }
      )
    ).toEqual({ kind: 'definition', id: 'openai' });

    expect(
      resolveProviderSetupTarget(
        { kind: 'definition', id: 'openai' },
        { definitions: [], showAgy: true }
      )
    ).toEqual({ kind: 'agy' });

    expect(
      resolveProviderSetupTarget({ kind: 'agy' }, { definitions: [openaiDef], showAgy: false })
    ).toEqual({ kind: 'definition', id: 'openai' });

    expect(resolveProviderSetupTarget(null, { definitions: [], showAgy: false })).toBeNull();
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
