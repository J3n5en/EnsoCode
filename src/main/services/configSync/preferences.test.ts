import { SMART_COMPACT_MODES } from '@shared/smartCompactMode';
import { describe, expect, it } from 'vitest';
import { validateBundle } from './codec';
import { CONFIG_SYNC_FIELD_POLICY, SYNC_FIELDS } from './index';
import { planImport } from './merge';
import type { ConfigSyncBundle } from './types';

const baseState = (): ConfigSyncBundle['state'] => ({
  providers: [],
  skills: [],
  mcpServers: [],
  instructions: [],
  presets: [],
  agentTypes: [],
  subagentModels: [],
});

const bundle = (state: Partial<ConfigSyncBundle['state']>): ConfigSyncBundle => ({
  format: 'enso-config',
  version: 1,
  createdAt: '2025-09-05T00:00:00.000Z',
  state: { ...baseState(), ...state },
  resources: { skills: [], instructions: [] },
  secretsIncluded: false,
});

describe('config sync portable preference contract', () => {
  it('keeps auto-fetch settings outside the portable configuration schema', () => {
    const provider = {
      id: 'provider',
      name: 'Provider',
      api: 'openai-completions' as const,
      baseUrl: 'https://example.test',
      enabled: false,
      models: [],
    };
    const device = {
      autoFetchModels: true,
      modelRefreshIntervalHours: 48,
      knownModelIds: ['deleted'],
      modelRefreshStatus: { ok: true, at: 1 },
      proxy: { mode: 'custom', url: 'http://user:pass@127.0.0.1:7890' },
    };
    const localProvider = { ...provider, ...device };
    for (const [field, value] of Object.entries(device)) {
      const deviceSettings = { [field]: value };
      expect(() =>
        validateBundle(bundle({ providers: [{ ...provider, ...deviceSettings }] }))
      ).toThrow();
    }
    const incoming = validateBundle(bundle({ providers: [provider] }));
    expect(planImport({ ...baseState() }, incoming, 'replace').state.providers).toEqual([provider]);
    expect(
      planImport({ ...baseState(), providers: [localProvider] }, incoming, 'replace').state
        .providers
    ).toEqual([localProvider]);
  });

  it('本机文件打开规则及应用路径不进入配置同步字段', () => {
    expect(CONFIG_SYNC_FIELD_POLICY.fileOpenRules).toEqual({
      mode: 'excluded',
      reason: expect.stringContaining('device-local'),
    });
    expect(SYNC_FIELDS).not.toContain('fileOpenRules');
  });
  it('将安全的通用偏好列为 portable，并明确保留本机背景资源与设备策略', () => {
    const portable = [
      'theme',
      'accentColor',
      'language',
      'terminalTheme',
      'terminalFontSize',
      'terminalFontFamily',
      'terminalFontWeight',
      'terminalFontWeightBold',
      'favoriteTerminalThemes',
      'statusLineSegments',
      'loadLocalSkills',
      'loadHarnessAssets',
      'exploreFoldEnabled',
      'rtkEnabled',
      'editMode',
      'titleSummaryEnabled',
      'toolBatchLabelEnabled',
      'intentPredictionEnabled',
      'smartCompactEnabled',
      'smartCompactModel',
      'smartCompactMode',
      'backgroundCompaction',
      'memoryEmbeddingModel',
      'memoryChatModel',
      'memoryDistillEnabled',
      'memoryKgEnabled',
      'openChangesOnFileEdit',
      'filesShowHiddenEntries',
      'compactReadOnlyTools',
      'expandLiveEdits',
      'expandLiveReasoning',
      'autoExpandImageViews',
      'autoCollapseTurns',
      'autoCollapseOldTurns',
      'autoCollapseOldTurnsHours',
      'pureModeEnabled',
      'pureModeKeepTurns',
      'turnCollapseRetentionDays',
      'planApprovalFullText',
      'collapseCompletedActivity',
      'collapseLiveActivity',
      'liveActivityFoldDelaySec',
      'pastedTextFileMinChars',
      'pinUnfinishedTodos',
      'chatWide',
      'navRailSide',
      'chatTypography',
      'notifyMainAgentOnly',
      'maxActiveCoworkers',
      'generationStallTimeoutMin',
      'autoArchiveIdleDays',
      'autoArchiveMergedWorktrees',
      'autoDeleteArchivedDays',
      'activeRetentionMinutes',
      'backgroundRandomInterval',
      'backgroundOpacity',
      'backgroundBlur',
      'backgroundBrightness',
      'backgroundSaturation',
      'backgroundMask',
      'backgroundComposerOpacity',
      'backgroundCodeOpacity',
      'backgroundSizeMode',
      'disabledBuiltinTools',
      'keybindings',
      'usageModelPricing',
    ] as const;
    for (const field of portable) {
      expect(CONFIG_SYNC_FIELD_POLICY[field]).toEqual({ mode: 'portable' });
      expect(SYNC_FIELDS).toContain(field);
    }

    expect(CONFIG_SYNC_FIELD_POLICY.hashlineEditEnabled).toEqual({
      mode: 'excluded',
      reason: expect.stringContaining('legacy'),
    });
    expect(SYNC_FIELDS).not.toContain('hashlineEditEnabled');
    expect(SYNC_FIELDS).not.toContain('bashInterceptEnabled');
    expect(CONFIG_SYNC_FIELD_POLICY.backgroundImageEnabled).toEqual({
      mode: 'excluded',
      reason: expect.stringContaining('appearance'),
    });
    expect(CONFIG_SYNC_FIELD_POLICY.backgroundSourceType).toEqual({
      mode: 'excluded',
      reason: expect.stringContaining('appearance'),
    });
    for (const field of [
      'backgroundImageEnabled',
      'backgroundSourceType',
      'backgroundImagePath',
      'backgroundFolderPath',
      'backgroundUrlPath',
      'backgroundRandomEnabled',
      'backgroundRefreshNonce',
    ] as const) {
      expect(CONFIG_SYNC_FIELD_POLICY[field].mode).toBe('excluded');
      expect(SYNC_FIELDS).not.toContain(field);
    }
  });

  it('接受所有可移植偏好的合法域值', () => {
    const input = bundle({
      theme: 'sync-terminal',
      accentColor: 'teal',
      language: 'zh',
      terminalTheme: 'Dracula',
      terminalFontSize: 16,
      terminalFontFamily: 'Iosevka',
      terminalFontWeight: '600',
      terminalFontWeightBold: 'bold',
      favoriteTerminalThemes: ['Dracula', 'Solarized'],
      statusLineSegments: ['model', 'context'],
      loadLocalSkills: false,
      loadHarnessAssets: true,
      exploreFoldEnabled: true,
      rtkEnabled: false,
      editMode: 'apply_patch',
      openChangesOnFileEdit: true,
      filesShowHiddenEntries: true,
      compactReadOnlyTools: false,
      expandLiveEdits: false,
      expandLiveReasoning: true,
      autoExpandImageViews: true,
      autoCollapseTurns: true,
      autoCollapseOldTurns: true,
      autoCollapseOldTurnsHours: 168,
      pureModeEnabled: true,
      pureModeKeepTurns: 10,
      turnCollapseRetentionDays: 7,
      planApprovalFullText: true,
      collapseCompletedActivity: true,
      collapseLiveActivity: true,
      liveActivityFoldDelaySec: 5,
      pastedTextFileMinChars: 50_000,
      pinUnfinishedTodos: false,
      navRailSide: 'right',
      notifyMainAgentOnly: false,
      maxActiveCoworkers: 8,
      generationStallTimeoutMin: 30,
      autoArchiveIdleDays: 30,
      autoArchiveMergedWorktrees: true,
      autoDeleteArchivedDays: 15,
      activeRetentionMinutes: 120,
      backgroundRandomInterval: 600,
      backgroundOpacity: 0.5,
      backgroundBlur: 10,
      backgroundBrightness: 1.2,
      backgroundSaturation: 0.8,
      backgroundMask: 0.4,
      backgroundComposerOpacity: 0.7,
      borderOpacity: 0.25,
      backgroundCodeOpacity: 0.6,
      backgroundSizeMode: 'contain',
      disabledBuiltinTools: ['subagent', 'browser'],
      keybindings: { 'open-settings': 'mod+shift+o' },
      usageModelPricing: {
        'model-1': { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
      },
    });
    expect(validateBundle(input).state).toMatchObject(input.state);
  });

  it('接受运行时定义的全部智能压缩档位，并丢弃已移除的 bash 拦截开关', () => {
    for (const smartCompactMode of SMART_COMPACT_MODES) {
      const input = bundle({ bashInterceptEnabled: true, smartCompactMode });
      const state = validateBundle(input).state;
      expect(state).toMatchObject({ smartCompactMode });
      expect(state).not.toHaveProperty('bashInterceptEnabled');
    }
  });

  it('拒绝运行时解析器不接受的智能压缩档位', () => {
    expect(() => validateBundle(bundle({ smartCompactMode: 'aggressive' as never }))).toThrow();
  });

  it('工作过程即时折叠与原有的延时折叠都能随配置导入', () => {
    for (const value of [0, 1, 5, 60]) {
      const incoming = validateBundle(
        bundle({ collapseLiveActivity: true, liveActivityFoldDelaySec: value })
      );
      expect(
        planImport({ ...baseState() }, incoming, 'replace').state.liveActivityFoldDelaySec
      ).toBe(value);
    }
  });

  it('提醒条显示开关随配置包导入，关闭状态不丢，非布尔值被拒', () => {
    const incoming = validateBundle(bundle({ reminderBarVisible: false }));
    expect(planImport({ ...baseState() }, incoming, 'replace').state.reminderBarVisible).toBe(
      false
    );
    expect(() => validateBundle(bundle({ reminderBarVisible: 'no' as never }))).toThrow();
  });

  it('文件树隐藏条目开关随配置包导入，非布尔值被拒', () => {
    const incoming = validateBundle(bundle({ filesShowHiddenEntries: true }));
    expect(planImport({ ...baseState() }, incoming, 'replace').state.filesShowHiddenEntries).toBe(
      true
    );
    expect(() => validateBundle(bundle({ filesShowHiddenEntries: 'no' as never }))).toThrow();
  });

  it('接受旧配置包里已移除的按住说话快捷键，但不写回', () => {
    const input = bundle({
      keybindings: { 'voice-hold': 'mod+shift+v', 'open-settings': 'mod+o' },
    });
    expect(validateBundle(input).state.keybindings).toEqual({ 'open-settings': 'mod+o' });
  });

  it('接受运行时可持久化的正数字号和空快捷键覆盖', () => {
    const input = bundle({
      terminalFontSize: 64,
      keybindings: { 'open-settings': '' },
    });
    expect(validateBundle(input).state).toMatchObject(input.state);
  });

  it('拒绝越界、非法枚举和错误结构的可移植偏好', () => {
    const cases: Array<[string, unknown]> = [
      ['theme', 'neon'],
      ['accentColor', 'neon'],
      ['language', 'fr'],
      ['terminalFontSize', 0],
      ['terminalFontWeight', '650'],
      ['favoriteTerminalThemes', [1]],
      ['statusLineSegments', ['not-a-segment']],
      ['autoCollapseOldTurns', 'yes'],
      ['autoCollapseOldTurnsHours', 2],
      ['autoCollapseOldTurnsHours', 24.5],
      ['pureModeEnabled', 'yes'],
      ['pureModeKeepTurns', 4],
      ['turnCollapseRetentionDays', 2],
      ['turnCollapseRetentionDays', '7'],
      ['planApprovalFullText', 'yes'],
      ['liveActivityFoldDelaySec', -1],
      ['liveActivityFoldDelaySec', 61],
      ['liveActivityFoldDelaySec', 0.5],
      ['maxActiveCoworkers', 0],
      ['generationStallTimeoutMin', 1.5],
      ['autoArchiveIdleDays', 1.5],
      ['autoDeleteArchivedDays', -1],
      ['activeRetentionMinutes', 1.5],
      ['backgroundRandomInterval', 4],
      ['backgroundOpacity', 1.1],
      ['backgroundBlur', 21],
      ['backgroundBrightness', -0.1],
      ['backgroundMask', 1.1],
      ['backgroundSizeMode', 'stretch'],
      ['disabledBuiltinTools', [1]],
      ['keybindings', { action: 1 }],
      ['usageModelPricing', { model: { input: -1 } }],
    ];
    for (const [field, value] of cases) {
      expect(() => validateBundle(bundle({ [field]: value })), field).toThrow();
    }
  });

  it('合并智能压缩档位并计入设置摘要，丢弃已移除的 bash 拦截开关', () => {
    const result = planImport(
      {
        ...baseState(),
        smartCompactMode: 'auto',
      },
      bundle({ bashInterceptEnabled: true, smartCompactMode: 'thorough' }),
      'merge'
    );

    expect(result.state).toMatchObject({ smartCompactMode: 'thorough' });
    expect(result.state).not.toHaveProperty('bashInterceptEnabled');
    expect(result.summary).toContainEqual(
      expect.objectContaining({
        category: 'settings',
        updated: 1,
        fields: expect.arrayContaining(['smartCompactMode']),
      })
    );
  });

  it('导入旧轮次默认折叠开关和时限时写进状态', () => {
    const result = planImport(
      {
        ...baseState(),
        autoCollapseOldTurns: false,
        autoCollapseOldTurnsHours: 24,
        pureModeEnabled: false,
        pureModeKeepTurns: 5,
        turnCollapseRetentionDays: 30,
      },
      bundle({
        autoCollapseOldTurns: true,
        autoCollapseOldTurnsHours: 720,
        pureModeEnabled: true,
        pureModeKeepTurns: 10,
        turnCollapseRetentionDays: 7,
      }),
      'merge'
    );
    expect(result.state).toMatchObject({
      autoCollapseOldTurns: true,
      autoCollapseOldTurnsHours: 720,
      pureModeEnabled: true,
      pureModeKeepTurns: 10,
      turnCollapseRetentionDays: 7,
    });
    expect(result.summary).toContainEqual(
      expect.objectContaining({
        category: 'settings',
        fields: expect.arrayContaining([
          'autoCollapseOldTurns',
          'autoCollapseOldTurnsHours',
          'pureModeEnabled',
          'pureModeKeepTurns',
          'turnCollapseRetentionDays',
        ]),
      })
    );
  });

  it('导入计划待审批全文开关时写进状态', () => {
    const result = planImport(
      { ...baseState(), planApprovalFullText: false },
      bundle({ planApprovalFullText: true }),
      'merge'
    );
    expect(result.state).toMatchObject({ planApprovalFullText: true });
    expect(result.summary).toContainEqual(
      expect.objectContaining({
        category: 'settings',
        fields: expect.arrayContaining(['planApprovalFullText']),
      })
    );
  });

  it('导入持续记忆触发设置时真正写进状态', () => {
    const result = planImport(
      {
        ...baseState(),
        continuousMemoryTrigger: { mode: 'ratio', ratio: 0.5, tokens: 81_000 },
      },
      bundle({ continuousMemoryTrigger: { mode: 'calibrated', ratio: 0.6, tokens: 120_000 } }),
      'merge'
    );

    expect(result.state).toMatchObject({
      continuousMemoryTrigger: { mode: 'calibrated', ratio: 0.6, tokens: 120_000 },
    });
    expect(result.summary).toContainEqual(
      expect.objectContaining({
        category: 'settings',
        fields: expect.arrayContaining(['continuousMemoryTrigger']),
      })
    );
  });

  it('导入后台压缩设置时写进状态，非法包在校验时拒绝', () => {
    const result = planImport(
      {
        ...baseState(),
        backgroundCompaction: { enabled: false, ratio: 0.65, claudeNative: false },
      },
      bundle({ backgroundCompaction: { enabled: true, ratio: 0.8, claudeNative: true } }),
      'merge'
    );
    expect(result.state).toMatchObject({
      backgroundCompaction: { enabled: true, ratio: 0.8, claudeNative: true },
    });
    expect(result.summary).toContainEqual(
      expect.objectContaining({
        category: 'settings',
        fields: expect.arrayContaining(['backgroundCompaction']),
      })
    );
    expect(() =>
      validateBundle(
        bundle({ backgroundCompaction: { enabled: true, ratio: 2, claudeNative: false } })
      )
    ).toThrow(/backgroundCompaction/);
  });

  it('旧 hashline 开关载荷经 codec 迁移后覆盖 canonical 模式，新枚举优先', () => {
    const current = { ...baseState(), editMode: 'apply_patch' };
    const legacy = validateBundle(bundle({ hashlineEditEnabled: true }));
    expect(planImport(current, legacy, 'merge').state).toMatchObject({ editMode: 'apply_patch' });

    const mixed = validateBundle(bundle({ editMode: 'replace', hashlineEditEnabled: true }));
    expect(planImport(current, mixed, 'merge').state).toMatchObject({ editMode: 'replace' });
  });

  it('替换移除本机 provider 或 preset 时清理失效的本机选择', () => {
    const result = planImport(
      {
        ...baseState(),
        providers: [
          {
            id: 'local-provider',
            name: 'Local Provider',
            api: 'openai-completions',
            baseUrl: 'https://local.example.test',
            enabled: true,
            models: [{ id: 'local-model' }],
          },
        ],
        defaultModel: { providerId: 'local-provider', modelId: 'local-model' },
        presets: [{ id: 'local-preset', name: 'Local', skillIds: [], mcpServerIds: [] }],
        defaultPresetId: 'local-preset',
      },
      bundle({}),
      'replace'
    );

    expect(result.state.defaultModel).toBeNull();
    expect(result.state.defaultPresetId).toBe('default');
    expect(result.summary).toContainEqual(
      expect.objectContaining({
        category: 'settings',
        updated: 2,
        fields: expect.arrayContaining(['defaultModel', 'defaultPresetId']),
      })
    );
  });

  it('不含编辑设置的载荷保留本机模式，并把本机旧开关收敛成 canonical 单状态', () => {
    const current = { ...baseState(), hashlineEditEnabled: true } as Record<string, unknown>;
    const result = planImport(current, bundle({ theme: 'light' }), 'merge');
    expect(result.state.editMode).toBe('apply_patch');
    expect(result.state).not.toHaveProperty('hashlineEditEnabled');
  });

  it('导入只覆盖包中出现的偏好，缺省字段保留本机值并计入设置摘要', () => {
    const current = {
      ...baseState(),
      theme: 'dark',
      language: 'en',
      keybindings: { 'open-settings': 'mod+,' },
      usageModelPricing: { local: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } },
      backgroundOpacity: 0.9,
      editMode: 'replace',
    } as Record<string, unknown>;
    const result = planImport(
      current,
      bundle({ theme: 'light', keybindings: { 'open-settings': 'mod+shift+o' } }),
      'merge'
    );

    expect(result.state).toMatchObject({
      theme: 'light',
      language: 'en',
      keybindings: { 'open-settings': 'mod+shift+o' },
      usageModelPricing: current.usageModelPricing,
      backgroundOpacity: 0.9,
      editMode: 'replace',
    });
    expect(result.summary).toContainEqual(
      expect.objectContaining({ category: 'settings', updated: 2 })
    );
  });

  it('导入不改变本机 computer 开关（需本机授权，键鼠不可撤回）', () => {
    const incoming = bundle({ disabledBuiltinTools: ['browser'] });
    expect(
      planImport({ disabledBuiltinTools: ['memory', 'computer'] }, incoming, 'merge').state
        .disabledBuiltinTools
    ).toEqual(['browser', 'computer']);
    expect(
      planImport(
        { disabledBuiltinTools: [] },
        bundle({ disabledBuiltinTools: ['computer'] }),
        'replace'
      ).state.disabledBuiltinTools
    ).toEqual([]);
    expect(planImport({}, incoming, 'merge').state.disabledBuiltinTools).toEqual([
      'browser',
      'computer',
    ]);
  });
});
