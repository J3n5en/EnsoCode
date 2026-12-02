import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildMemberEnv, contactBoundFromFile, secretaryDir } from './env';
import { classifyTool } from './toolKinds';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function appData(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'replay-env-'));
  dirs.push(dir);
  mkdirSync(secretaryDir(dir, 'default'), { recursive: true });
  mkdirSync(secretaryDir(dir, 's-1'), { recursive: true });
  writeFileSync(
    path.join(secretaryDir(dir, 's-1'), 'profile.json'),
    JSON.stringify({ name: '小测' })
  );
  return dir;
}

describe('成员环境', () => {
  it('系统提示来自当前代码，工具表只含 schema、不带执行入口', () => {
    const env = buildMemberEnv({
      appData: appData(),
      member: 'default',
      members: ['default', 's-1'],
      recordedToolNames: ['plugin_enso-github__github_view', 'bash', 'session_list'],
    });
    expect(env.system).toContain('secretary');
    // 有同事时提示词带上同事名
    expect(env.system).toContain('小测');
    const names = env.tools.map((tool) => tool.name);
    expect(names).toContain('silence_turn');
    expect(names).toContain('session_list');
    expect(names).toContain('secretary_message');
    expect(names).toContain('memory_write');
    expect(names).toContain('plugin_enso-github__github_view');
    expect(names).not.toContain('bash');
    // 未绑定联系方式时不给 contact_send_file
    expect(names).not.toContain('contact_send_file');
    expect(new Set(names).size).toBe(names.length);
    for (const tool of env.tools)
      expect(Object.keys(tool).sort()).toEqual(['description', 'name', 'parameters']);
  });

  it('联系方式判断与宿主同口径', () => {
    expect(contactBoundFromFile(null)).toBe(false);
    expect(contactBoundFromFile({ chat: { id: 1 } })).toBe(true);
    expect(contactBoundFromFile({ telegramRoutes: [{}], telegramGroups: [] })).toBe(false);
    expect(contactBoundFromFile({ ownerId: 7, telegramRoutes: [{}], telegramGroups: [] })).toBe(
      true
    );
  });

  it('工具分类：silence_turn 是决策，list/read 类只读，写入与插件工具按副作用', () => {
    expect(classifyTool('silence_turn')).toBe('decision');
    expect(classifyTool('session_read')).toBe('read');
    expect(classifyTool('github_pr_view')).toBe('read');
    expect(classifyTool('memory_search')).toBe('read');
    for (const name of [
      'session_create',
      'session_send',
      'session_stop',
      'github_merge_pr',
      'cleanup_apply',
      'todo_item_add',
      'schedule_add',
      'memory_write',
      'contact_send_file',
      'needs_user_escalate',
      'result_mark_done',
      'ask_user',
      'plugin_enso-telegram__telegram_reply',
    ])
      expect(classifyTool(name)).toBe('effect');
  });
});
