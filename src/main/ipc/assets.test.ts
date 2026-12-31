import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_SKILL_CONFIG_BYTES } from '@shared/skillConfig';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  userData: '',
  settings: null as Record<string, unknown> | null,
  showItemInFolder: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => mocks.userData },
  shell: { showItemInFolder: mocks.showItemInFolder },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
}));
vi.mock('./settings', () => ({ readSettings: () => mocks.settings }));
vi.mock('../services/agentHost', () => ({
  agentDataDir: () => mocks.userData,
  customWorkflowPresetDir: () => mocks.userData,
  menuPluginSkillPaths: () => [],
  readSettingsState: () => undefined,
}));

import { registerAssetHandlers } from './assets';

// 审计 J5b：INSTRUCTIONS_READ 在 local=false 时直接读请求里的 sourcePath（写回源文件却要登记校验），
// 渲染层/远端传任意路径即可读出任意文件。现在只认 id，读取位置由 Main 按设置里登记的条目推导。
describe('INSTRUCTIONS_READ 只认已登记条目', () => {
  const id = '4aade2cb-d2a1-47c3-a4a2-848f28571a97';
  let tmp: string;
  let source: string;
  let secret: string;
  const read = (...args: unknown[]) =>
    mocks.handlers.get(IPC_CHANNELS.INSTRUCTIONS_READ)?.({}, ...args);
  const register = (entry: Record<string, unknown>) => {
    mocks.settings = { 'enso-settings': { state: { instructions: [entry] } } };
  };

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'enso-instructions-'));
    mocks.userData = path.join(tmp, 'userData');
    source = path.join(tmp, 'CLAUDE.md');
    secret = path.join(tmp, 'settings.json');
    writeFileSync(source, '# 指令');
    writeFileSync(secret, '{"apiKey":"sk-secret"}');
    mocks.settings = null;
    mocks.handlers.clear();
    registerAssetHandlers();
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('未登记的 id 不读盘，请求带来的源文件路径不被采信', () => {
    expect(read(id, false, secret)).toMatchObject({ ok: false, content: '' });
  });

  it('已登记条目按登记的源文件读取，请求里换成别的路径也不被采信', () => {
    register({ id, sourcePath: source, local: false });
    expect(read(id, false, secret)).toEqual({ ok: true, content: '# 指令' });
  });

  it('已复制为本地副本的条目按 id 推导副本路径，不看请求里的 local 标记', () => {
    register({ id, sourcePath: source, local: true });
    mkdirSync(path.join(mocks.userData, 'instructions'), { recursive: true });
    writeFileSync(path.join(mocks.userData, 'instructions', `${id}.md`), '# 本地副本');
    expect(read(id, false, secret)).toEqual({ ok: true, content: '# 本地副本' });
  });

  it('非 uuid 的 id 不读盘（防路径穿越）', () => {
    register({ id: '../../settings', local: true });
    expect(read('../../settings', true)).toMatchObject({ ok: false, content: '' });
  });
});

// 设置 → Skills 的右键菜单：渲染层只传 id 与相对路径，读取与定位的位置全部由 Main 推导
describe('ASSETS_SKILL_READ / ASSETS_SKILL_REVEAL 只认登记的技能条目', () => {
  let tmp: string;
  let skillDir: string;
  let outside: string;
  const read = (...args: unknown[]) =>
    mocks.handlers.get(IPC_CHANNELS.ASSETS_SKILL_READ)?.({}, ...args);
  const reveal = (...args: unknown[]) =>
    mocks.handlers.get(IPC_CHANNELS.ASSETS_SKILL_REVEAL)?.({}, ...args);
  const readConfig = (...args: unknown[]) =>
    mocks.handlers.get(IPC_CHANNELS.ASSETS_SKILL_CONFIG_READ)?.({}, ...args);
  const writeConfig = (...args: unknown[]) =>
    mocks.handlers.get(IPC_CHANNELS.ASSETS_SKILL_CONFIG_WRITE)?.({}, ...args);

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'enso-skill-menu-'));
    mocks.userData = path.join(tmp, 'userData');
    skillDir = path.join(tmp, '中文技能 目录.v1');
    outside = path.join(tmp, 'outside');
    mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(skillDir, 'SKILL.md'), '# 中文技能\n');
    writeFileSync(path.join(skillDir, 'scripts', 'run.sh'), '#!/bin/sh\n');
    writeFileSync(path.join(outside, 'secret.md'), '# secret\n');
    mocks.settings = {
      'enso-settings': {
        state: { skills: [{ id: 'skill-1', name: '中文技能', path: skillDir }] },
      },
    };
    mocks.showItemInFolder.mockReset();
    registerAssetHandlers();
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('按登记的技能目录读 SKILL.md，路径与正文一起返回', () => {
    expect(read('skill-1')).toEqual({
      ok: true,
      filePath: path.join(skillDir, 'SKILL.md'),
      body: '# 中文技能\n',
    });
  });

  it('请求里多传的路径不被采信', () => {
    expect(read('skill-1', path.join(outside, 'secret.md'))).toMatchObject({
      body: '# 中文技能\n',
    });
  });

  it('未登记的 id 返回 not-found', () => {
    expect(read('skill-x')).toEqual({ ok: false, error: 'not-found' });
    expect(read(undefined)).toEqual({ ok: false, error: 'not-found' });
  });

  it('在文件管理器中定位 SKILL.md', () => {
    expect(reveal('skill-1')).toEqual({ ok: true });
    expect(mocks.showItemInFolder).toHaveBeenCalledWith(path.join(skillDir, 'SKILL.md'));
  });

  it('一层的脚本文件可以定位', () => {
    expect(reveal('skill-1', 'scripts/run.sh')).toEqual({ ok: true });
    expect(mocks.showItemInFolder).toHaveBeenCalledWith(path.join(skillDir, 'scripts', 'run.sh'));
  });

  it.skipIf(process.platform === 'win32')(
    '技能目录是符号链接时定位登记的路径，与「复制路径」给出的一致',
    () => {
      const linked = path.join(tmp, 'linked-skill');
      symlinkSync(skillDir, linked, 'dir');
      mocks.settings = {
        'enso-settings': {
          state: { skills: [{ id: 'skill-1', name: '中文技能', path: linked }] },
        },
      };
      const copied = read('skill-1') as { filePath: string };
      expect(reveal('skill-1')).toEqual({ ok: true });
      expect(mocks.showItemInFolder).toHaveBeenCalledWith(copied.filePath);
      expect(copied.filePath).toBe(path.join(linked, 'SKILL.md'));
    }
  );

  it.each(['../secret.md', '../../etc/passwd', '/etc/passwd', 'scripts/../../secret.md'])(
    '越界路径 %s 被拒绝且不打开文件管理器',
    (rel) => {
      expect(reveal('skill-1', rel)).toEqual({ ok: false, error: 'invalid-path' });
      expect(mocks.showItemInFolder).not.toHaveBeenCalled();
    }
  );

  it('未登记的 id 不定位任何文件', () => {
    expect(reveal('skill-x')).toEqual({ ok: false, error: 'not-found' });
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  });

  it('按技能 id 读写配置，额外路径参数不被采信', () => {
    expect(readConfig('skill-1')).toEqual({ ok: true, content: '' });
    expect(writeConfig('skill-1', 'Use the checklist.')).toEqual({
      ok: true,
      bytes: Buffer.byteLength('Use the checklist.'),
    });
    expect(readConfig('skill-1', path.join(outside, 'secret.md'))).toEqual({
      ok: true,
      content: 'Use the checklist.',
    });
    expect(writeConfig('skill-x', 'x')).toEqual({ ok: false, error: 'not-found' });
    expect(readConfig('skill-x')).toEqual({ ok: false, error: 'not-found' });
  });

  it('配置写入拒绝非字符串与超限内容', () => {
    expect(writeConfig('skill-1', 123)).toEqual({ ok: false, error: 'invalid-content' });
    expect(writeConfig('skill-1', 'x'.repeat(MAX_SKILL_CONFIG_BYTES + 1))).toEqual({
      ok: false,
      error: 'too-large',
    });
  });
});
