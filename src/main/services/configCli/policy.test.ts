import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLI_FIELD_POLICY, type CliFieldPolicy } from './fieldPolicy';
import { describeConfig, isSecretName, planSet } from './policy';

const read = (file: string) => readFileSync(join(process.cwd(), file), 'utf8');

/** Main 登记的全部设置字段，按源码读取，与 policy 的实现无关 */
const SETTINGS_FIELDS = [
  ...(read('src/main/ipc/settings.ts')
    .split('export const SETTINGS_STATE_FIELDS = [')[1]
    ?.split('] as const')[0]
    ?.matchAll(/'([A-Za-z0-9]+)'/g) ?? []),
].map((match) => match[1]);

describe('configCli 字段策略', () => {
  it('读到了全部设置字段', () => {
    expect(SETTINGS_FIELDS.length).toBeGreaterThan(150);
    expect(SETTINGS_FIELDS).toContain('theme');
  });

  it('每个设置字段的 CLI 处置与改造前逐项一致', () => {
    const schema = describeConfig({}, SETTINGS_FIELDS);
    const listed = schema.keys.map((key) => key.path);
    const notWritable = schema.keys.filter((key) => !key.writable).map((key) => key.path);

    expect(SETTINGS_FIELDS.filter((field) => !listed.includes(field)).sort()).toEqual([
      'projectGroups',
      'projects',
    ]);
    expect(notWritable.sort()).toEqual(
      [
        'agy',
        'autoRestartForUpdate',
        'autoUpdate',
        'backgroundFolderPath',
        'backgroundImagePath',
        'backgroundUrlPath',
        'contextMenuOpen',
        'customCaCertPath',
        'exaApiKey',
        'fileOpenRules',
        'gitExecutablePath',
        'gitCommitPromptCustomized',
        'instructions',
        'remoteScreenEnabled',
        'remoteScreenLockInput',
        'remoteScreenLockView',
        'skills',
        'terminalShell',
        'updateChannel',
        'windowsLocalShell',
        'worktreeRoot',
        'wincExecutablePath',
      ].sort()
    );
    expect(schema.keys.filter((key) => key.requiresRestart).map((key) => key.path)).toEqual(
      expect.arrayContaining(['autoUpdate', 'autoRestartForUpdate', 'updateChannel'])
    );
    expect(schema.keys.filter((key) => key.secret)).toEqual([
      {
        path: 'exaApiKey',
        type: 'unknown',
        writable: false,
        requiresRestart: false,
        secret: true,
      },
    ]);
    expect(
      SETTINGS_FIELDS.filter((field) => !isSecretName(field) && /secret/i.test(field))
    ).toEqual(['secretaryEnabled', 'secretaryContextGenerationsEnabled']);
    expect(isSecretName('secretToken')).toBe(true);
  });

  it('remoteScreenEnabled 不能经配置 CLI 打开或关闭', () => {
    expect(
      planSet({ remoteScreenEnabled: false }, 'remoteScreenEnabled', true, SETTINGS_FIELDS).ok
    ).toBe(false);
    expect(
      planSet({ remoteScreenEnabled: true }, 'remoteScreenEnabled', false, SETTINGS_FIELDS).ok
    ).toBe(false);
  });

  it('remote screen lock picture cannot be changed from the config CLI', () => {
    expect(
      planSet({ remoteScreenLockView: false }, 'remoteScreenLockView', true, SETTINGS_FIELDS).ok
    ).toBe(false);
    expect(
      planSet({ remoteScreenLockInput: false }, 'remoteScreenLockInput', true, SETTINGS_FIELDS).ok
    ).toBe(false);
  });

  it('schema 黑名单与改造前逐项一致', () => {
    const { blacklist, notes } = describeConfig({}, SETTINGS_FIELDS);
    expect([...blacklist.writeDeniedFields].sort()).toEqual(
      [
        'agy',
        'backgroundFolderPath',
        'backgroundImagePath',
        'contextMenuOpen',
        'fileOpenRules',
        'gitCommitPromptCustomized',
        'remoteScreenEnabled',
        'remoteScreenLockInput',
        'remoteScreenLockView',
        'terminalShell',
        'windowsLocalShell',
        'worktreeRoot',
      ].sort()
    );
    expect([...blacklist.entryLevelDeniedFields].sort()).toEqual(['instructions', 'skills']);
    expect([...blacklist.readDeniedFields].sort()).toEqual(['projectGroups', 'projects']);
    expect(notes.requiresRestart).toEqual({
      autoUpdate: 'The updater reads this at startup; toggle it in Settings or restart the app.',
      autoRestartForUpdate:
        'The updater reads this at startup; change it in Settings or restart the app.',
      updateChannel: 'The updater reads this at startup; switch it in Settings or restart the app.',
    });
  });

  it('技能配置不是设置字段，配置 CLI 不暴露也不接受', () => {
    expect(SETTINGS_FIELDS.some((field) => /skillconfig/i.test(field))).toBe(false);
    const schema = describeConfig({}, SETTINGS_FIELDS);
    expect(schema.keys.some((key) => /skillconfig/i.test(key.path))).toBe(false);
    expect(planSet({}, 'skillConfigs', { a: 'b' }, SETTINGS_FIELDS).ok).toBe(false);
  });
});

describe('docs/config-cli.md 与 CLI_FIELD_POLICY 一致', () => {
  const lines = read('docs/config-cli.md').split('\n');
  const fieldsIn = (text: string) =>
    [...text.matchAll(/`([A-Za-z0-9]+)`/g)]
      .map((match) => match[1])
      .filter((name) => Object.hasOwn(CLI_FIELD_POLICY, name))
      .sort();
  const tableRows = (...labels: string[]) =>
    labels.map((label) => lines.find((line) => line.startsWith(`| ${label} |`)) ?? '').join('\n');
  const declared = (match: (policy: CliFieldPolicy) => boolean) =>
    Object.entries(CLI_FIELD_POLICY)
      .filter(([, policy]) => match(policy))
      .map(([field]) => field)
      .sort();

  it('黑名单表列出的字段与 manifest 一致', () => {
    expect(fieldsIn(tableRows('文件路径', '执行命令', '本机文件配对标记'))).toEqual(
      declared((policy) => policy === 'read-only')
    );
    expect(fieldsIn(tableRows('技能 / 指令装卸'))).toEqual(
      declared((policy) => policy === 'entries-read-only')
    );
    expect(fieldsIn(tableRows('项目数据'))).toEqual(declared((policy) => policy === 'hidden'));
    expect(fieldsIn(tableRows('密钥和凭据'))).toEqual(
      declared((policy) => policy === 'not-secret')
    );
  });

  it('需重启清单与 manifest 一致', () => {
    const intro = lines.findIndex((line) => line.includes('只改设置不会生效'));
    const bullets = lines.slice(intro + 1).filter((line, index, rest) => {
      const before = rest.slice(0, index + 1);
      return line.startsWith('- ') && before.every((l) => l === '' || l.startsWith('- '));
    });
    expect(intro).toBeGreaterThan(0);
    expect(fieldsIn(bullets.join('\n'))).toEqual(
      declared((policy) => typeof policy === 'object' && 'restart' in policy)
    );
  });
});

describe('backgroundCompaction', () => {
  it('合法对象通过，缺字段、越界比例和多余键拒绝', () => {
    const fields = ['backgroundCompaction'];
    expect(
      planSet({}, 'backgroundCompaction', { enabled: true, ratio: 0.65 }, fields)
    ).toMatchObject({
      ok: true,
      field: 'backgroundCompaction',
      value: { enabled: true, ratio: 0.65 },
    });
    expect(
      planSet({}, 'backgroundCompaction', { enabled: true, ratio: 0.4 }, fields)
    ).toMatchObject({ ok: false });
    expect(planSet({}, 'backgroundCompaction', { enabled: false }, fields).ok).toBe(false);
    expect(
      planSet({}, 'backgroundCompaction', { enabled: true, ratio: 0.65, extra: 1 }, fields).ok
    ).toBe(false);
  });
});

describe('planApprovalFullText', () => {
  it('缺键状态下也拒绝非布尔值，合法布尔值通过', () => {
    const fields = ['planApprovalFullText'];
    expect(planSet({}, 'planApprovalFullText', true, fields)).toMatchObject({
      ok: true,
      field: 'planApprovalFullText',
      value: true,
    });
    expect(planSet({}, 'planApprovalFullText', false, fields)).toMatchObject({
      ok: true,
      field: 'planApprovalFullText',
      value: false,
    });
    expect(planSet({}, 'planApprovalFullText', 'yes', fields)).toMatchObject({ ok: false });
    expect(planSet({}, 'planApprovalFullText', 1, fields)).toMatchObject({ ok: false });
  });
});

describe('filesShowHiddenEntries', () => {
  it('缺键状态下也拒绝非布尔值，合法布尔值通过', () => {
    const fields = ['filesShowHiddenEntries'];
    expect(planSet({}, 'filesShowHiddenEntries', true, fields)).toMatchObject({
      ok: true,
      field: 'filesShowHiddenEntries',
      value: true,
    });
    expect(planSet({}, 'filesShowHiddenEntries', false, fields)).toMatchObject({
      ok: true,
      field: 'filesShowHiddenEntries',
      value: false,
    });
    expect(planSet({}, 'filesShowHiddenEntries', 'yes', fields)).toMatchObject({ ok: false });
    expect(planSet({}, 'filesShowHiddenEntries', 1, fields)).toMatchObject({ ok: false });
    expect(planSet({}, 'filesShowHiddenEntries', null, fields)).toMatchObject({ ok: false });
  });
});
