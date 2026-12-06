import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ExtensionPluginInstallPreview,
  ExtensionPluginSummary,
} from '@shared/extensionPlugins/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatInstallPreview, formatPluginList, runPluginCommand } from './pluginCli';

const preview: ExtensionPluginInstallPreview = {
  token: 't1',
  id: 'demo.hello',
  name: 'Hello',
  version: '1.0.0',
  description: 'say hi',
  permissions: ['agent.tool', 'net.fetch'],
  fsRead: [],
  fsWrite: [],
  netDomains: ['api.example.com'],
  viewEmbeds: [],
  mcpServers: [],
  mcpTools: [],
  env: ['GITHUB_TOKEN'],
  interop: ['enso.example.github'],
  resident: true,
  styles: true,
  events: [{ event: 'session_start', mode: 'observe', failClosed: false }],
  schedules: [{ id: 'sweep', intervalSeconds: 3600 }],
  tools: [{ name: 'greet', description: 'greet someone' }],
  hasRenderer: false,
  warnings: ['w1'],
  expands: true,
};

function deps(answer = true) {
  const out: string[] = [];
  const call = vi.fn(async (command: Record<string, unknown>) => {
    if (command.action === 'stage' || command.action === 'restage') return { ok: true, preview };
    if (command.action === 'list')
      return { ok: true, plugins: [], notice: { discarded: ['old.one'], unreadable: true } };
    if (command.action === 'check')
      return {
        ok: true,
        checked: 2,
        available: 1,
        failed: 0,
        plugins: [{ id: 'demo.hello', name: 'Hello', version: '1.0.0', availableVersion: '1.2.0' }],
      };
    if (command.action === 'logs') return { ok: true, text: 'line-a\nline-b\n' };
    if (command.action === 'config-get')
      return {
        ok: true,
        fields: [
          {
            key: 'baseUrl',
            title: '地址',
            description: '',
            secret: false,
            set: true,
            value: 'https://x',
          },
          { key: 'token', title: 'Token', description: '', secret: true, set: false },
        ],
      };
    return { ok: true };
  });
  return {
    out,
    call,
    deps: {
      call,
      confirm: vi.fn(async () => answer),
      ask: vi.fn(async () => 'typed-secret'),
      log: (line: string) => out.push(line),
      cwd: '/home/u',
      interactive: true,
    },
  };
}

describe('enso-server plugin', () => {
  it('check：列出有新版本的插件和更新命令', async () => {
    const { call, out, deps: d } = deps();
    await runPluginCommand(['check'], d);
    expect(call).toHaveBeenLastCalledWith({ cmd: 'plugin', action: 'check' });
    const text = out.join('\n');
    expect(text).toContain('demo.hello 1.0.0 → 1.2.0');
    expect(text).toContain('enso-server plugin reload demo.hello');
  });

  it('列表里带上可更新版本', () => {
    const summary = {
      id: 'demo.hello',
      name: 'Hello',
      version: '1.0.0',
      state: 'enabled',
      availableVersion: '1.2.0',
    } as ExtensionPluginSummary;
    expect(formatPluginList([summary])).toContain('有新版本 1.2.0');
  });

  it('reload：从记录的来源重新暂存，确认后提交', async () => {
    const { call, deps: d } = deps(true);
    await runPluginCommand(['reload', 'demo.hello'], d);
    expect(call).toHaveBeenNthCalledWith(1, { cmd: 'plugin', action: 'restage', id: 'demo.hello' });
    expect(call).toHaveBeenNthCalledWith(2, { cmd: 'plugin', action: 'commit', token: 't1' });
  });

  it('logs：打印插件日志末尾', async () => {
    const { call, out, deps: d } = deps();
    await runPluginCommand(['logs', 'demo.hello'], d);
    expect(call).toHaveBeenLastCalledWith({ cmd: 'plugin', action: 'logs', id: 'demo.hello' });
    expect(out.join('\n')).toContain('line-b');
  });

  it('logs --file：读日志文件；其他参数报用法错误且不发命令', async () => {
    const { call, deps: d } = deps();
    await runPluginCommand(['logs', 'demo.hello', '--file'], d);
    expect(call).toHaveBeenLastCalledWith({
      cmd: 'plugin',
      action: 'logs',
      id: 'demo.hello',
      file: true,
    });
    call.mockClear();
    await expect(runPluginCommand(['logs', 'demo.hello', '--files'], d)).rejects.toThrow(
      'logs <id> [--file]'
    );
    expect(call).not.toHaveBeenCalled();
  });

  it('列表里带上最近错误', () => {
    const summary = {
      id: 'demo.hello',
      name: 'Hello',
      version: '1.0.0',
      state: 'crashed',
      lastError: { at: 1, message: 'Error: kaput\n    at x' },
    } as ExtensionPluginSummary;
    expect(formatPluginList([summary])).toContain('Error: kaput');
    expect(formatPluginList([summary])).not.toContain('at x');
  });

  it('安装预览列出权限、网络域名、工具与警告', () => {
    const text = formatInstallPreview(preview);
    for (const part of ['demo.hello', '1.0.0', 'agent.tool', 'api.example.com', 'greet', 'w1'])
      expect(text).toContain(part);
    expect(text).toContain('GITHUB_TOKEN');
    expect(text).toContain('常驻：是');
    expect(text).toContain('修改界面样式：主题 CSS 可以改变应用的任意界面');
    expect(text).toContain('session_start');
    expect(text).toContain('sweep');
  });

  it('安装预览列出 sessionOpen 声明的名字，没声明时不出现这一行', () => {
    expect(formatInstallPreview(preview)).not.toContain('会话打开时按会话追加');
    const text = formatInstallPreview({
      ...preview,
      sessionOpen: { tools: ['board_post'], mcpServers: [], env: ['BOARD_ID'] },
    });
    expect(text).toContain('会话打开时按会话追加：工具 board_post；环境变量 BOARD_ID');
  });

  it('只带主题 CSS 时权限行不写「无」', () => {
    const text = formatInstallPreview({ ...preview, permissions: [] });
    expect(text).toContain('修改界面样式');
    expect(text).not.toContain('权限：无');
  });

  it('有外部页面时列出 origin，没有时不加这一行', () => {
    expect(formatInstallPreview({ ...preview, viewEmbeds: ['http://127.0.0.1:6080'] })).toContain(
      '嵌入的外部页面：http://127.0.0.1:6080'
    );
    expect(formatInstallPreview(preview)).not.toContain('嵌入的外部页面');
  });

  it('list 提示登记表问题，notice-dismiss 确认后不再提示', async () => {
    const { out, call, deps: d } = deps();
    await runPluginCommand(['list'], d);
    const text = out.join('\n');
    expect(text).toContain('old.one');
    expect(text).toContain('registry.json.unreadable');
    expect(text).toContain('notice-dismiss');
    await runPluginCommand(['notice-dismiss'], d);
    expect(call).toHaveBeenLastCalledWith({ cmd: 'plugin', action: 'notice-dismiss' });
  });

  it('列表为空时给出提示', () => {
    expect(formatPluginList([])).toContain('无');
    const summary = {
      id: 'demo.hello',
      name: 'Hello',
      version: '1.0.0',
      state: 'enabled',
      pendingVersion: '1.1.0',
    } as ExtensionPluginSummary;
    const text = formatPluginList([summary]);
    expect(text).toContain('demo.hello');
    expect(text).toContain('1.1.0');
  });

  it('install：相对路径按 cwd 解析，确认后提交', async () => {
    const { call, deps: d } = deps(true);
    await runPluginCommand(['install', 'plugins/hello.zip'], d);
    expect(call).toHaveBeenNthCalledWith(1, {
      cmd: 'plugin',
      action: 'stage',
      path: '/home/u/plugins/hello.zip',
    });
    expect(call).toHaveBeenNthCalledWith(2, { cmd: 'plugin', action: 'commit', token: 't1' });
  });

  it('install：http(s) 链接原样暂存，不拼到 cwd 上', async () => {
    const { call, deps: d } = deps(true);
    await runPluginCommand(['install', 'https://example.com/hello.zip', '--yes'], d);
    expect(call).toHaveBeenNthCalledWith(1, {
      cmd: 'plugin',
      action: 'stage',
      url: 'https://example.com/hello.zip',
    });
  });

  it('install：拒绝确认则丢弃暂存', async () => {
    const { call, deps: d } = deps(false);
    await runPluginCommand(['install', '/srv/hello'], d);
    expect(call).toHaveBeenLastCalledWith({ cmd: 'plugin', action: 'discard', token: 't1' });
  });

  it('install：非交互终端必须带 --yes', async () => {
    const { call, deps: d } = deps(true);
    await expect(
      runPluginCommand(['install', '/srv/hello'], { ...d, interactive: false })
    ).rejects.toThrow('--yes');
    expect(call).toHaveBeenLastCalledWith({ cmd: 'plugin', action: 'discard', token: 't1' });
    await runPluginCommand(['install', '/srv/hello', '--yes'], { ...d, interactive: false });
    expect(call).toHaveBeenLastCalledWith({ cmd: 'plugin', action: 'commit', token: 't1' });
  });

  it('按 id 的动作', async () => {
    const { call, deps: d } = deps();
    await runPluginCommand(['disable', 'demo.hello'], d);
    expect(call).toHaveBeenLastCalledWith({ cmd: 'plugin', action: 'disable', id: 'demo.hello' });
    await expect(runPluginCommand(['enable'], d)).rejects.toThrow('用法');
    await runPluginCommand(['inject-anywhere', 'a.b'], d);
    expect(call).toHaveBeenLastCalledWith({ cmd: 'plugin', action: 'inject-anywhere', id: 'a.b' });
    await runPluginCommand(['dev', 'a.b'], d);
    expect(call).toHaveBeenLastCalledWith({ cmd: 'plugin', action: 'dev-on', id: 'a.b' });
    await runPluginCommand(['dev-off', 'a.b'], d);
    expect(call).toHaveBeenLastCalledWith({ cmd: 'plugin', action: 'dev-off', id: 'a.b' });
    await expect(runPluginCommand(['bogus'], d)).rejects.toThrow('用法');
  });

  it('config：不带赋值时列出配置，密钥只显示是否已设置', async () => {
    const { out, deps: d } = deps();
    await runPluginCommand(['config', 'demo.hello'], d);
    const text = out.join('\n');
    expect(text).toContain('baseUrl');
    expect(text).toContain('https://x');
    expect(text).toMatch(/token.*未设置/);
  });

  it('config：key=value 设置，--unset 清除，空值在交互终端里提示输入', async () => {
    const { call, deps: d } = deps();
    await runPluginCommand(['config', 'demo.hello', 'baseUrl=https://y', '--unset', 'token'], d);
    expect(call).toHaveBeenLastCalledWith({
      cmd: 'plugin',
      action: 'config-set',
      id: 'demo.hello',
      values: { baseUrl: 'https://y', token: null },
    });
    await runPluginCommand(['config', 'demo.hello', 'token='], d);
    expect(d.ask).toHaveBeenCalledWith('token');
    expect(call).toHaveBeenLastCalledWith({
      cmd: 'plugin',
      action: 'config-set',
      id: 'demo.hello',
      values: { token: 'typed-secret' },
    });
    await expect(
      runPluginCommand(['config', 'demo.hello', 'token='], { ...d, interactive: false })
    ).rejects.toThrow('交互');
    await expect(runPluginCommand(['config', 'demo.hello', 'oops'], d)).rejects.toThrow('用法');
  });
});

const scratch: string[] = [];
/** 这些用例要起 tsc 和 node --test 子进程，机器负载高时 5 秒默认超时不够 */
const SPAWN_TIMEOUT_MS = 60_000;

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'enso-plugin-cli-'));
  scratch.push(dir);
  return dir;
}

const validManifest = {
  schemaVersion: 1,
  id: 'enso.example.hello',
  name: 'Hello',
  version: '0.1.0',
  description: 'hi',
  permissions: [] as string[],
};

describe('enso-server plugin validate / init', () => {
  it('pack：本地打包并输出哈希；testing：写入测试桩和示例，不连接服务', async () => {
    const root = tempDir();
    const plugin = join(root, 'hello');
    mkdirSync(plugin);
    writeFileSync(join(plugin, 'enso-plugin.json'), JSON.stringify(validManifest));
    const { call, out, deps: d } = deps();
    await runPluginCommand(['testing', plugin], d);
    expect(readFileSync(join(plugin, 'enso-testing.mjs'), 'utf8')).toContain('mountMain');
    expect(readFileSync(join(plugin, 'enso-testing.d.mts'), 'utf8')).toContain(
      'function mountMain'
    );
    expect(readFileSync(join(plugin, 'test', 'main.test.mjs'), 'utf8')).toContain('mountMain');
    await runPluginCommand(['pack', plugin, '--out', join(root, 'out.zip')], d);
    expect(out.join('\n')).toMatch(/enso\.example\.hello 0\.1\.0 → .*out\.zip/);
    expect(out.join('\n')).toMatch(/sha256 [0-9a-f]{64}/);
    await expect(runPluginCommand(['pack', plugin, '--bad'], d)).rejects.toThrow('用法');
    expect(call).not.toHaveBeenCalled();
  });

  it('validate：清单不合法、入口缺失或不是文件时抛出错误，且不连接服务', async () => {
    const root = tempDir();
    const { call, deps: d } = deps();
    await expect(runPluginCommand(['validate', join(root, 'missing')], d)).rejects.toThrow(
      '找不到插件目录'
    );
    const bad = join(root, 'bad');
    mkdirSync(bad);
    writeFileSync(join(bad, 'enso-plugin.json'), '{');
    await expect(runPluginCommand(['validate', bad], d)).rejects.toThrow('不是合法 JSON');
    writeFileSync(join(bad, 'enso-plugin.json'), JSON.stringify({ ...validManifest, id: 'Hello' }));
    await expect(runPluginCommand(['validate', bad], d)).rejects.toThrow('id 不合法');
    writeFileSync(
      join(bad, 'enso-plugin.json'),
      JSON.stringify({ ...validManifest, engines: { enso: '>=99.0.0' } })
    );
    await expect(runPluginCommand(['validate', bad], d)).rejects.toThrow('需要 Enso >=99.0.0');

    const plugin = join(root, 'plugin');
    mkdirSync(plugin);
    writeFileSync(
      join(plugin, 'enso-plugin.json'),
      JSON.stringify({
        ...validManifest,
        permissions: ['ui.slot'],
        main: 'main.mjs',
        renderer: 'ui.js',
      })
    );
    await expect(runPluginCommand(['validate', plugin], d)).rejects.toThrow('入口不存在：main');
    writeFileSync(join(plugin, 'main.mjs'), 'export {}\n');
    mkdirSync(join(plugin, 'ui.js'));
    await expect(runPluginCommand(['validate', plugin], d)).rejects.toThrow(
      '入口不是文件：renderer'
    );
    expect(call).not.toHaveBeenCalled();
  });

  it('validate：未知字段只警告，入口存在则通过', async () => {
    const plugin = join(tempDir(), 'ok');
    mkdirSync(plugin);
    writeFileSync(join(plugin, 'main.mjs'), 'export {}\n');
    writeFileSync(
      join(plugin, 'enso-plugin.json'),
      JSON.stringify({ ...validManifest, main: 'main.mjs', marketplace: true })
    );
    const { out, call, deps: d } = deps();
    await runPluginCommand(['validate', plugin], d);
    const text = out.join('\n');
    expect(text).toContain('忽略未知字段 marketplace');
    expect(text).toContain('通过');
    expect(call).not.toHaveBeenCalled();
  });

  it(
    'init：默认插件能类型检查、自带测试能通过、能 validate 和 pack',
    async () => {
      const root = tempDir();
      const { out, call, deps: d } = deps();
      await runPluginCommand(['init', 'hello', '--id', 'enso.example.hello'], { ...d, cwd: root });
      expect(call).not.toHaveBeenCalled();
      const dir = join(root, 'hello');
      const manifest = JSON.parse(readFileSync(join(dir, 'enso-plugin.json'), 'utf8'));
      expect(manifest).toMatchObject({
        schemaVersion: 1,
        id: 'enso.example.hello',
        main: 'main.mjs',
      });
      expect(manifest.renderer).toBeUndefined();
      expect(manifest.permissions).toEqual(['agent.tool']);
      expect(manifest.contributes.agentTools[0].name).toBe('hello');
      expect(existsSync(join(dir, 'ui.js'))).toBe(false);
      expect(out.join('\n')).toContain('node --test');
      await runPluginCommand(['validate', dir], d);
      expect(out.join('\n')).toContain('通过');
      typecheck(dir);
      expect(nodeTest(dir)).toMatch(/# pass 1\b/);
      expect(existsSync(join(dir, 'enso-testing.d.mts'))).toBe(true);
      writeFileSync(join(dir, 'test/mount-types.mjs'), MOUNT_TYPES);
      const jsconfigPath = join(dir, 'jsconfig.json');
      const jsconfig = JSON.parse(readFileSync(jsconfigPath, 'utf8')) as { include: string[] };
      jsconfig.include.push('test/mount-types.mjs');
      writeFileSync(jsconfigPath, `${JSON.stringify(jsconfig, null, 2)}\n`);
      typecheck(dir);
      writeFileSync(
        join(dir, 'test/mount-types.mjs'),
        MOUNT_TYPES.replace('focusSubagent', 'notReal')
      );
      expect(() => typecheck(dir)).toThrow();
      await runPluginCommand(['pack', dir, '--out', join(root, 'hello.zip')], d);
      expect(out.join('\n')).toMatch(/enso\.example\.hello 0\.1\.0 → .*hello\.zip/);
    },
    SPAWN_TIMEOUT_MS
  );

  it(
    'init --ui --view：渲染模块和侧栏页面都能类型检查，页面调用的方法有测试',
    async () => {
      const root = tempDir();
      const { deps: d } = deps();
      for (const flags of [['--ui'], ['--view'], ['--view', '--ui']]) {
        const dir = join(root, flags.join('').replaceAll('-', ''));
        await runPluginCommand(['init', dir, ...flags], d);
        await runPluginCommand(['validate', dir], d);
        const manifest = JSON.parse(readFileSync(join(dir, 'enso-plugin.json'), 'utf8'));
        const ui = flags.includes('--ui');
        const view = flags.includes('--view');
        expect(manifest.renderer).toBe(ui ? 'ui.js' : undefined);
        expect(manifest.permissions.includes('ui.slot')).toBe(ui);
        expect(manifest.permissions.includes('ui.view')).toBe(view);
        expect(existsSync(join(dir, 'view.html'))).toBe(view);
        typecheck(dir);
        expect(nodeTest(dir)).toMatch(view ? /# pass 2\b/ : /# pass 1\b/);
      }
      const viewDir = join(root, 'view');
      expect(readFileSync(join(viewDir, 'view.html'), 'utf8')).toContain('<script src="view.js">');
      const viewSource = readFileSync(join(viewDir, 'view.js'), 'utf8');
      writeFileSync(join(viewDir, 'view.js'), viewSource.replace('enso.call(', 'enso.cal('));
      expect(() => typecheck(viewDir)).toThrow();
    },
    SPAWN_TIMEOUT_MS
  );

  it('init：参数严格解析，不覆盖已有文件，拒绝非法 id', async () => {
    const root = tempDir();
    const { call, deps: d } = deps();
    for (const flags of [['--ui', '--ui'], ['--bogus'], ['--id'], ['--id', 'a.b', '--id', 'c.d']])
      await expect(runPluginCommand(['init', join(root, 'x'), ...flags], d)).rejects.toThrow(
        '用法'
      );
    expect(existsSync(join(root, 'x'))).toBe(false);
    await expect(
      runPluginCommand(['init', join(root, 'nope'), '--id', 'Hello'], d)
    ).rejects.toThrow('id 不合法');

    const dir = join(root, 'taken');
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'test', 'main.test.mjs'), 'mine\n');
    await expect(runPluginCommand(['init', dir], d)).rejects.toThrow('test/main.test.mjs');
    expect(readFileSync(join(dir, 'test', 'main.test.mjs'), 'utf8')).toBe('mine\n');
    expect(existsSync(join(dir, 'enso-plugin.json'))).toBe(false);
    rmSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'view.html'), 'mine\n');
    await expect(runPluginCommand(['init', dir, '--view'], d)).rejects.toThrow('view.html');
    await runPluginCommand(['init', dir], d);
    expect(readFileSync(join(dir, 'view.html'), 'utf8')).toBe('mine\n');
    expect(call).not.toHaveBeenCalled();
  });

  it('init：目录里的符号链接不会把文件写到目标目录以外', async () => {
    const root = tempDir();
    const { deps: d } = deps();
    const outside = join(root, 'outside');
    mkdirSync(outside);

    const dangling = join(root, 'dangling');
    mkdirSync(dangling);
    symlinkSync(join(outside, 'main.mjs'), join(dangling, 'main.mjs'));
    await expect(runPluginCommand(['init', dangling], d)).rejects.toThrow('main.mjs');

    const linkedTest = join(root, 'linked-test');
    mkdirSync(linkedTest);
    symlinkSync(outside, join(linkedTest, 'test'));
    await expect(runPluginCommand(['init', linkedTest], d)).rejects.toThrow('test');

    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(dangling, 'enso-plugin.json'))).toBe(false);
    expect(existsSync(join(linkedTest, 'enso-plugin.json'))).toBe(false);

    const linkedSkills = join(root, 'linked-skills');
    mkdirSync(linkedSkills);
    symlinkSync(outside, join(linkedSkills, 'skills'));
    await expect(runPluginCommand(['init', linkedSkills], d)).rejects.toThrow('skills');
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(linkedSkills, 'enso-plugin.json'))).toBe(false);
  });

  it('init：示例 skill 的 frontmatter 名等于目录名，且 validate 通过', async () => {
    const root = tempDir();
    const { out, deps: d } = deps();
    await runPluginCommand(['init', 'hello', '--id', 'enso.example.notes'], { ...d, cwd: root });
    const skillFile = join(root, 'hello', 'skills', 'notes', 'SKILL.md');
    expect(readFileSync(skillFile, 'utf8').startsWith('---\nname: notes\n')).toBe(true);
    const manifest = JSON.parse(readFileSync(join(root, 'hello', 'enso-plugin.json'), 'utf8')) as {
      contributes: { skills: string[] };
    };
    expect(manifest.contributes.skills).toEqual(['skills/notes']);
    await runPluginCommand(['validate', join(root, 'hello')], d);
    expect(out.join('\n')).toContain('通过');
  });
});

// 在插件目录里跑 `tsc -p jsconfig.json`，和用户的用法一致；临时目录在 macOS 上经过符号链接
const MOUNT_TYPES = `import { fire, mountMain } from '../enso-testing.mjs';
import { activate } from '../main.mjs';

export async function typecheckMount() {
  const plugin = await mountMain(activate, {
    manifest: { permissions: ['session.focus', 'session.read'] },
    dir: new URL('.', import.meta.url),
  });
  const stop = plugin.enso.session.onTurnEnd(() => {});
  stop();
  plugin.logs.map((entry) => entry.level + entry.args.length);
  await plugin.enso.session.focusSubagent('parent', 'agent');
  await plugin.enso.session.openChildRun('parent', 'child');
  await plugin.exported('noop', {});
  await fire([plugin], 'input', { text: '' }, undefined, { timeoutMs: 1, totalTimeoutMs: 2 });
  const listed = await plugin.enso.session.list({ scope: 'project' });
  listed.sessions.map((session) => session.id);
}
`;

function typecheck(dir: string): void {
  execFileSync(
    process.execPath,
    [
      join(process.cwd(), 'node_modules/typescript/bin/tsc'),
      '-p',
      'jsconfig.json',
      '--pretty',
      'false',
    ],
    { cwd: dir, encoding: 'utf8' }
  );
}

function nodeTest(dir: string): string {
  return execFileSync(process.execPath, ['--test', '--test-reporter=tap'], {
    cwd: dir,
    encoding: 'utf8',
  });
}
