// enso.cmd 是 Windows 批处理，macOS 上不能执行。同文件末尾的静态检查只读源码。
import { execFile, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { startConfigCli } from '../services/configCli/server';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

function packagedUserData(homeDir: string): string {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'enso-code');
  }
  return path.join(homeDir, '.config', 'enso-code');
}

describe.skipIf(process.platform === 'win32')('enso shim', () => {
  const root = realpathSync(mkdtempSync(path.join('/tmp', 'es-')));
  const app = path.join(root, 'EnsoCode.app');
  const shim = path.join(app, 'Contents', 'Resources', 'bin', 'enso');
  const script = path.join(app, 'Contents', 'Resources', 'cli', 'enso-cli.mjs');
  const binary = path.join(app, 'Contents', 'MacOS', 'EnsoCode');
  const binLog = path.join(root, 'binary.log');
  const openLog = path.join(root, 'open.log');
  const openDir = path.join(root, 'fakebin');
  const link = path.join(root, 'usrbin', 'enso');
  const work = path.join(root, 'work');
  const home = path.join(root, 'home');

  function writeExec(file: string, body: string): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body, { mode: 0o755 });
    chmodSync(file, 0o755);
  }

  mkdirSync(path.join(work, 'config'), { recursive: true });
  mkdirSync(path.dirname(shim), { recursive: true });
  mkdirSync(path.dirname(script), { recursive: true });
  mkdirSync(path.dirname(link), { recursive: true });
  copyFileSync(path.join(repoRoot, 'build', 'bin', 'enso'), shim);
  chmodSync(shim, 0o755);
  copyFileSync(path.join(repoRoot, 'scripts', 'enso-cli.mjs'), script);
  writeExec(
    binary,
    `#!/bin/sh
{
  printf 'ENV %s\\n' "\${ELECTRON_RUN_AS_NODE-}"
  printf 'PWD %s\\n' "$(pwd)"
  for arg in "$@"; do
    printf 'ARG %s\\n' "$arg"
  done
  printf 'END\\n'
} >> ${JSON.stringify(binLog)}
exec ${JSON.stringify(process.execPath)} "$@"
`
  );
  writeExec(
    path.join(openDir, 'open'),
    `#!/bin/sh
{
  for arg in "$@"; do
    printf 'ARG %s\\n' "$arg"
  done
  printf 'END\\n'
} >> ${JSON.stringify(openLog)}
`
  );
  symlinkSync(shim, link);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${openDir}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
  };
  delete env.ENSO_USER_DATA_DIR;

  function resetLogs(): void {
    rmSync(binLog, { force: true });
    rmSync(openLog, { force: true });
  }

  function run(args: string[]) {
    resetLogs();
    return spawnSync(link, args, { cwd: work, env, encoding: 'utf8', timeout: 5000 });
  }

  function binaryRecord(): { flag: string; pwd: string; args: string[] } {
    const text = readFileSync(binLog, 'utf8');
    const flag = /^ENV (.*)$/m.exec(text)?.[1] ?? '';
    const pwd = /^PWD (.*)$/m.exec(text)?.[1] ?? '';
    const args = [...text.matchAll(/^ARG (.*)$/gm)].map((match) => match[1] ?? '');
    return { flag, pwd, args };
  }

  function openArgs(): string[] {
    if (!existsSync(openLog)) return [];
    const text = readFileSync(openLog, 'utf8');
    return [...text.matchAll(/^ARG (.*)$/gm)].map((match) => match[1] ?? '');
  }

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each([['config', 'help'], ['trigger', 'help'], ['plugin'], ['help'], ['-h'], ['--help']])(
    'dispatches %j through the bundled runtime',
    (...argv: string[]) => {
      const result = run(argv);
      expect(binaryRecord()).toEqual({ flag: '1', pwd: work, args: [script, ...argv] });
      expect(openArgs()).toEqual([]);
      if (argv[0] === 'config') {
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('enso config get');
      }
    }
  );

  it('opens a folder for a bare invocation, including one named config', () => {
    for (const args of [[], ['.'], ['./config']]) {
      const result = run(args);
      const dir = args[0] === './config' ? path.join(work, 'config') : work;
      expect(result.status).toBe(0);
      expect(openArgs()).toEqual(['-a', app, dir]);
      expect(existsSync(binLog)).toBe(false);
    }
  });

  it('reads theme from the platform default userData', async () => {
    const userData = packagedUserData(home);
    mkdirSync(userData, { recursive: true });
    const state: Record<string, unknown> = { theme: 'light' };
    const cli = await startConfigCli(userData, {
      fields: ['theme'],
      readState: () => state,
      patch: (field, value) => {
        state[field] = value;
        return { ok: true };
      },
      reload: () => true,
      applyProxy: async () => ({ ok: true }),
    });
    try {
      resetLogs();
      // 必须异步拉起：同步 spawn 会卡住本进程事件循环，cli socket 无法回包。
      const result = await execFileAsync(link, ['config', 'get', 'theme'], {
        cwd: work,
        env,
        timeout: 5000,
      });
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, key: 'theme', value: 'light' });
    } finally {
      cli.close();
    }
  });
});

describe('enso.cmd', () => {
  it('dispatches the same six subcommands (batch file, not run on macOS)', () => {
    const cmd = readFileSync(path.join(repoRoot, 'build', 'bin', 'enso.cmd'), 'utf8');
    expect(cmd).toMatch(/for %%C in \(config trigger plugin help -h --help\)/);
    expect(cmd).toContain('set "ELECTRON_RUN_AS_NODE=1"');
    expect(cmd).toContain('%~dp0..\\cli\\enso-cli.mjs');
  });
});
