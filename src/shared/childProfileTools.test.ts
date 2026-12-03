import { describe, expect, it } from 'vitest';
import {
  BROWSER_AGENT_TOOL_IDS,
  childProfileShell,
  childProfileToolIds,
  childToolTier,
} from './childProfileTools';

describe('childToolTier', () => {
  it('内置 browser 类型走浏览器专用档：不给文件与 shell', () => {
    expect(
      childToolTier({ agentTypeName: 'browser', agentTypeTools: 'readonly', workspaceWrite: true })
    ).toBe('browser');
  });

  it('browser 档优先于"关掉工作区写"导致的只读档', () => {
    expect(
      childToolTier({ agentTypeName: 'browser', agentTypeTools: 'readonly', workspaceWrite: false })
    ).toBe('browser');
  });

  it('自定义类型重名 browser 但自己声明了全量工具时不接管浏览器档', () => {
    expect(
      childToolTier({ agentTypeName: 'browser', agentTypeTools: 'all', workspaceWrite: true })
    ).toBe('full');
  });

  it('只读类型与关掉工作区写都落到只读档', () => {
    expect(
      childToolTier({ agentTypeName: 'scout', agentTypeTools: 'readonly', workspaceWrite: true })
    ).toBe('readonly');
    expect(childToolTier({ agentTypeTools: 'readonly', workspaceWrite: true })).toBe('readonly');
    expect(
      childToolTier({ agentTypeName: 'worker', agentTypeTools: 'all', workspaceWrite: false })
    ).toBe('readonly');
    expect(
      childToolTier({ agentTypeName: 'worker', agentTypeTools: 'all', workspaceWrite: true })
    ).toBe('full');
  });
});

describe('childProfileToolIds', () => {
  it('父会话关闭 workspace_write 时 all 子代理也不能取得写工具', () => {
    expect(childProfileToolIds('all', { workspaceWrite: false })).toEqual(
      childProfileToolIds('readonly')
    );
  });

  it('apply_patch 的 all 只有 apply_patch，默认带沙箱 exec', () => {
    expect(childProfileToolIds('all')).toEqual([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'apply_patch',
      'task_output',
      'task_stop',
      'task_settle',
      'remind_me',
      'reminder_list',
      'reminder_cancel',
      'message_main_agent',
      'message_coworker',
      'codemode',
    ]);
    expect(childProfileToolIds('all')).not.toContain('edit');
    expect(childProfileToolIds('all')).not.toContain('write');
  });

  it('replace 用 edit/write，关沙箱并打开探后折叠时名单跟着变', () => {
    expect(
      childProfileToolIds('all', {
        editMode: 'replace',
        isolatedSandbox: false,
        exploreFold: true,
        shell: 'powershell',
      })
    ).toEqual([
      'read',
      'grep',
      'find',
      'ls',
      'powershell',
      'edit',
      'write',
      'task_output',
      'task_stop',
      'task_settle',
      'remind_me',
      'reminder_list',
      'reminder_cancel',
      'message_main_agent',
      'message_coworker',
      'explore_mark',
      'explore_fold',
    ]);
  });

  it('readonly 不带 shell 和写工具，但可以联网', () => {
    expect(childProfileToolIds('readonly', { isolatedSandbox: false })).toEqual([
      'read',
      'grep',
      'find',
      'ls',
      'web_search',
      'web_fetch',
      'message_main_agent',
      'message_coworker',
    ]);
  });

  it('关掉 web 分组后只读档不挂联网工具', () => {
    expect(childProfileToolIds('readonly', { isolatedSandbox: false, web: false })).toEqual([
      'read',
      'grep',
      'find',
      'ls',
      'message_main_agent',
      'message_coworker',
    ]);
  });

  it('浏览器类型只挂浏览器工具，没有文件与 shell', () => {
    const ids = childProfileToolIds('readonly', {
      agentTypeName: 'browser',
      isolatedSandbox: false,
    });
    expect(ids).toEqual([...BROWSER_AGENT_TOOL_IDS, 'message_main_agent', 'message_coworker']);
    expect(ids).not.toContain('read');
    expect(ids).not.toContain('bash');
  });

  it('关掉浏览器分组后浏览器类型没有工具可用', () => {
    expect(
      childProfileToolIds('readonly', {
        agentTypeName: 'browser',
        browserTools: false,
        isolatedSandbox: false,
      })
    ).toEqual(['message_main_agent', 'message_coworker']);
  });
});

describe('childProfileShell', () => {
  it('远程或非 win32 用 bash，本地 win32 默认 powershell', () => {
    expect(childProfileShell({ platform: 'win32', remote: true, preference: 'powershell' })).toBe(
      'bash'
    );
    expect(childProfileShell({ platform: 'darwin', preference: 'powershell' })).toBe('bash');
    expect(childProfileShell({ platform: 'win32' })).toBe('powershell');
    expect(childProfileShell({ platform: 'win32', preference: 'bash' })).toBe('bash');
  });
});
