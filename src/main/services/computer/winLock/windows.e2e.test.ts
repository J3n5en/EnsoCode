/**
 * 在真实 Windows 上装、攻击、卸载锁屏服务。会改系统，所以只在 CI 的一次性机器上跑：
 * 管理员权限 + ENSO_WIN_LOCK_E2E=1，先用 scripts/build-win-lock-service.mjs 编译。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LockServiceClient } from './client';
import { connectNative, holdFile, isInstalledService, type NativePipe } from './pipe';
import {
  encodeHello,
  encodeKey,
  encodeStart,
  LOCK_SERVICE_PIPE,
  LockServiceReader,
} from './protocol';
import { createLockServiceSetup } from './setup';

const ROOT = path.resolve(import.meta.dirname, '../../../../..');
const BUILT = path.join(ROOT, 'native/win-lock-service/dist/enso-lock-screen.exe');
const INSTALLED = 'C:\\Program Files\\EnsoCode Lock Screen';
const KEY = 'HKLM\\SOFTWARE\\EnsoCodeLockScreen';
const SERVICE = 'EnsoCodeLockScreen';
/** 已提权时直接走提权后的那一步，好指定别的用户 */
const STRANGER = 'S-1-5-21-1111111111-2222222222-3333333333-1001';

const run = (file: string, ...args: string[]) => {
  const done = spawnSync(file, args, { encoding: 'utf8', timeout: 90_000 });
  return { code: done.status, text: `${done.stdout}${done.stderr}` };
};
const powershell = (command: string) =>
  execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const running = () => /RUNNING/.test(run('sc.exe', 'query', SERVICE).text);
const installed = () => ({
  service: run('sc.exe', 'query', SERVICE).code === 0,
  files: existsSync(INSTALLED),
  registry: run('reg.exe', 'query', KEY).code === 0,
});
const NOTHING = { service: false, files: false, registry: false };

async function pipeCode(): Promise<string> {
  try {
    (await connectNative(LOCK_SERVICE_PIPE)).close();
    return 'connected';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? String(error);
  }
}
/** 上一位断开后服务要收拾一下才接下一位 */
async function dial(): Promise<NativePipe> {
  for (let i = 0; ; i += 1) {
    try {
      return await connectNative(LOCK_SERVICE_PIPE);
    } catch (error) {
      if (i > 100) throw error;
      await sleep(50);
    }
  }
}
async function hungUp(pipe: NativePipe): Promise<boolean> {
  for (let i = 0; i < 100; i += 1) {
    try {
      pipe.read();
    } catch {
      pipe.close();
      return true;
    }
    await sleep(50);
  }
  pipe.close();
  return false;
}

describe.skipIf(!process.env.ENSO_WIN_LOCK_E2E)(
  '真实 Windows 上的锁屏服务',
  { timeout: 180_000 },
  () => {
    let dir: string;
    let exe: string;
    let hash: string;
    const printServiceLog = () => {
      const log = path.join(INSTALLED, 'service.log');
      if (existsSync(log)) console.log(readFileSync(log, 'utf8'));
    };
    const setup = () =>
      createLockServiceSetup({ resourcesPath: dir, appPath: dir, client: process.execPath });

    beforeAll(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'enso-lock-e2e-'));
      exe = path.join(dir, 'win-lock-service/enso-lock-screen.exe');
      mkdirSync(path.dirname(exe));
      mkdirSync(path.join(dir, 'out/main'), { recursive: true });
      copyFileSync(BUILT, exe);
      copyFileSync(
        path.join(ROOT, 'out/main/lock-service.json'),
        path.join(dir, 'out/main/lock-service.json')
      );
      hash = JSON.parse(readFileSync(path.join(dir, 'out/main/lock-service.json'), 'utf8')).sha256;
      expect(installed()).toEqual(NOTHING);
    });
    afterAll(() => {
      run(exe, 'uninstall');
      rmSync(dir, { recursive: true, force: true });
    });

    it('refuses to install a file that is not the one EnsoCode shipped', () => {
      expect(run(exe, 'setup-install', '0'.repeat(64), process.execPath).code).toBe(3);
      expect(run(exe, 'install', '0'.repeat(64), STRANGER, process.execPath).code).toBe(3);
      expect(installed()).toEqual(NOTHING);
    });

    it('does not load a DLL planted next to the installer', () => {
      const planted = [
        'bcrypt',
        'dxgi',
        'd3d11',
        'wtsapi32',
        'oleaut32',
        'version',
        'cryptbase',
        'dwmapi',
        'uxtheme',
        'profapi',
        'propsys',
        'bcryptprimitives',
        'dxcore',
        'win32u',
      ];
      // 内容不是程序：只要被找到，进程就起不来
      for (const name of planted)
        writeFileSync(path.join(path.dirname(exe), `${name}.dll`), 'not a dll');
      try {
        const { code, text } = run(exe, 'version');
        expect(text).toContain('protocol 1');
        expect(code).toBe(0);
      } finally {
        for (const name of planted) rmSync(path.join(path.dirname(exe), `${name}.dll`));
      }
    });

    // 旧写法大约每一千次启动会中招一次，而且只在新目录里，所以每次都换目录、多跑几遍
    it('the elevated installer ignores a manifest and DLLs planted next to it', () => {
      const names = ['wtsapi32', 'dxgi', 'd3d11', 'bcrypt', 'shell32', 'advapi32', 'profapi'];
      const files = names.map((name) => `<file name="${name}.dll"/>`).join('');
      const manifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">${files}</assembly>`;
      const codes = new Map<number | null, number>();
      for (let i = 0; i < 1_500; i += 1) {
        const folder = mkdtempSync(path.join(dir, 'planted-'));
        const copy = path.join(folder, path.basename(exe));
        copyFileSync(exe, copy);
        writeFileSync(`${copy}.manifest`, manifest);
        mkdirSync(`${copy}.local`);
        for (const name of names) {
          writeFileSync(path.join(folder, `${name}.dll`), 'not a dll');
          writeFileSync(path.join(`${copy}.local`, `${name}.dll`), 'not a dll');
        }
        const { code } = run(copy, 'install', '0'.repeat(64), STRANGER, process.execPath);
        codes.set(code, (codes.get(code) ?? 0) + 1);
        rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
      }
      // 3：走到了核对哈希那一步。加载了假 DLL 的话进程根本起不来
      expect([...codes]).toEqual([[3, 1_500]]);
    });

    it('the installer cannot be swapped while it is held', async () => {
      const release = await holdFile(exe);
      try {
        expect(() => writeFileSync(exe, 'evil')).toThrow();
        expect(() => rmSync(exe)).toThrow();
        expect(() => renameSync(exe, `${exe}.old`)).toThrow();
        expect(() => renameSync(path.dirname(exe), `${path.dirname(exe)}-old`)).toThrow();
      } finally {
        release();
      }
    });

    it('gives up and leaves nothing behind when another program already owns the pipe name', async () => {
      const squatter = createServer();
      await new Promise<void>((resolve) => squatter.listen(LOCK_SERVICE_PIPE, resolve));
      try {
        expect(await setup()?.change(true)).toEqual({ ok: false, reason: 'failed' });
        expect(installed()).toEqual(NOTHING);
      } finally {
        await new Promise((resolve) => squatter.close(resolve));
      }
    });

    it('installs as LocalSystem in Program Files, writable by administrators only', async () => {
      expect(await setup()?.change(true)).toEqual({ ok: true });
      expect(running()).toBe(true);
      const config = run('sc.exe', 'qc', SERVICE).text;
      expect(config).toContain('LocalSystem');
      expect(config).toContain(`"${INSTALLED}\\enso-lock-screen.exe" service`);
      const writers = (target: string, property: string, write: string) =>
        powershell(
          `(Get-Acl '${target}').Access | Where-Object { $_.AccessControlType -eq 'Allow' -and ` +
            `($_.${property}.value__ -band ${write}) } | ForEach-Object { ` +
            `$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique`
        ).split(/\s+/);
      const admins = ['S-1-5-18', 'S-1-5-32-544'];
      const exePath = `${INSTALLED}\\enso-lock-screen.exe`;
      const registryPath = 'HKLM:\\SOFTWARE\\EnsoCodeLockScreen';
      // 写、追加、改属性、删、改权限、改属主、完全控制
      expect(writers(INSTALLED, 'FileSystemRights', '0x500D0156')).toEqual(admins);
      expect(writers(exePath, 'FileSystemRights', '0x500D0156')).toEqual(admins);
      // 次数账本和登记的用户都在这里
      expect(writers(registryPath, 'RegistryRights', '0x500D0026')).toEqual(admins);
      // 属主能改权限，所以也得是管理员组，不能是装它的那个人
      for (const target of [INSTALLED, exePath, registryPath]) {
        expect(powershell(`(Get-Acl '${target}').Owner`), target).toBe('BUILTIN\\Administrators');
      }
    });

    it('EnsoCode recognises the real service', async () => {
      const pipe = await dial();
      const facts = pipe.facts();
      pipe.close();
      expect(facts.pipeOwner).toBe('S-1-5-18');
      expect(isInstalledService(facts), JSON.stringify(facts)).toBe(true);
    });

    it('takes one caller at a time', async () => {
      const pipe = await dial();
      expect(await pipeCode()).toBe('EBUSY');
      pipe.close();
    });

    it('while unlocked it gives no picture and takes no key, whatever the caller claims', async () => {
      const pipe = await dial();
      const reader = new LockServiceReader();
      const events = [];
      pipe.write(encodeHello());
      let sent = false;
      for (let i = 0; i < 140; i += 1) {
        let data: Buffer | null = null;
        try {
          data = pipe.read();
        } catch {
          break;
        }
        if (data) events.push(...reader.push(data));
        if (!sent && events[0]?.kind === 'hello' && events[0].accepted) {
          sent = true;
          pipe.write(encodeStart({ maxWidth: 1920, maxHeight: 1200, quality: 80 }));
          pipe.write(encodeKey(1, { kind: 'text', text: 'a' }) as Buffer);
        }
        await sleep(50);
      }
      pipe.close();
      console.log('unlocked session:', JSON.stringify(events));
      expect(events[0]).toMatchObject({ kind: 'hello', protocol: 1 });
      expect(events.some((e) => e.kind === 'frame')).toBe(false);
      expect(events.some((e) => e.kind === 'key-result' && e.sent)).toBe(false);
      if (sent) expect(events.at(-1)).toEqual({ kind: 'unavailable' });
      expect(running()).toBe(true);
    });

    it('hangs up on garbage and keeps running', async () => {
      let seed = 7;
      const random = (n: number) => {
        seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fff_ffff;
        return (seed >> 8) % n;
      };
      const attacks = [
        Buffer.from('ffffffff', 'hex'),
        Buffer.from('00000000', 'hex'),
        Buffer.from('2100000001', 'hex'),
        Buffer.from('0100000005', 'hex'),
        // 没打招呼就要画面
        encodeStart({ maxWidth: 1920, maxHeight: 1200, quality: 80 }),
        ...Array.from({ length: 20 }, () => {
          const bytes = Buffer.from(Array.from({ length: 5 + random(60) }, () => random(256)));
          bytes.writeUInt32LE(1 + random(33), 0);
          return bytes;
        }),
      ];
      for (const bytes of attacks) {
        const pipe = await dial();
        pipe.write(bytes);
        expect(await hungUp(pipe), bytes.toString('hex')).toBe(true);
      }
      expect(running()).toBe(true);
    });

    it('refuses a program other than the registered EnsoCode', async () => {
      expect(run(exe, 'setup-install', hash, 'C:\\Windows\\System32\\notepad.exe').code).toBe(0);
      const client = new LockServiceClient();
      expect(await client.state()).toBe('refused');
    });

    it('another Windows user cannot even open the pipe', async () => {
      expect(run(exe, 'install', hash, STRANGER, process.execPath).code).toBe(0);
      expect(await pipeCode()).toBe('EACCES');
    });

    it('reinstalling and restarting keep the attempt count', async () => {
      run(
        'reg.exe',
        'add',
        KEY,
        '/v',
        'Attempts',
        '/t',
        'REG_SZ',
        '/d',
        '3 99999999999999 999',
        '/f'
      );
      expect(await setup()?.change(true)).toEqual({ ok: true });
      powershell(`Restart-Service ${SERVICE}`);
      expect(run('reg.exe', 'query', KEY, '/v', 'Attempts').text).toContain('3 99999999999999 999');
    });

    it('EnsoCode sends nothing to a program standing in for the stopped service', async () => {
      powershell(`Stop-Service ${SERVICE}`);
      const received: Buffer[] = [];
      let connections = 0;
      const impostor: Server = createServer((socket) => {
        connections += 1;
        socket.on('data', (chunk: Buffer) => received.push(chunk));
        socket.on('error', () => undefined);
      });
      await new Promise<void>((resolve) => impostor.listen(LOCK_SERVICE_PIPE, resolve));
      try {
        const client = new LockServiceClient();
        expect(await client.state()).toBe('untrusted');
        expect(await client.press({ kind: 'text', text: 'a' }, () => true)).toEqual({
          sent: false,
        });
        await sleep(500);
        expect(connections).toBe(1);
        expect(received).toEqual([]);
        // 真服务也不肯和它共用名字
        expect(run('sc.exe', 'start', SERVICE).code === 0 && running()).toBe(false);
      } finally {
        await new Promise((resolve) => impostor.close(resolve));
      }
    });

    // 控制台会话真的登录着，所以能真锁屏。但这台 Windows Server 掀开封面后不显示密码框，
    // 输密码解锁只能在真机上验证；这里用系统工具把会话从屏幕上拿走、再解锁着接回来
    it('shows the lock screen, passes keys on, limits guesses, and stops once the lock screen is gone', async ({
      onTestFinished,
    }) => {
      onTestFinished(printServiceLog);
      run('reg.exe', 'delete', KEY, '/v', 'Attempts', '/f');
      // 服务器版默认要先按 Ctrl+Alt+Del 才掀得开封面，Win11 默认不用
      const policy = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System';
      run('reg.exe', 'add', policy, '/v', 'DisableCAD', '/t', 'REG_DWORD', '/d', '1', '/f');
      expect(await setup()?.change(true)).toEqual({ ok: true });
      const client = new LockServiceClient();
      onTestFinished(() => client.keepConnected(false));
      expect(await client.state()).toBe('ready');
      const frames: string[] = [];
      let ended = false;
      client.createPreview().start(
        { sessionId: 's', maxWidth: 1280, maxHeight: 800, quality: 80 },
        {
          onFrame: (frame) => frames.push(frame.data),
          onUnavailable: () => {
            ended = true;
          },
        }
      );
      const until = async (what: string, ok: () => boolean, ms = 20_000) => {
        const end = Date.now() + ms;
        while (!ok()) {
          if (Date.now() > end) throw new Error(`timed out: ${what}`);
          await sleep(20);
        }
      };
      run('rundll32.exe', 'user32.dll,LockWorkStation');
      await until('the first picture', () => frames.length > 0);
      await sleep(3_000);
      const cover = frames.at(-1);
      expect(frames.length).toBeGreaterThan(2);

      const always = () => true;
      const space = await client.press({ kind: 'key', key: 'space' }, always);
      expect(space).toMatchObject({ sent: true });
      for (let i = 0; i < 200 && frames.at(-1) === cover; i += 1) await sleep(50);
      expect(frames.at(-1) === cover, 'the cover never lifted').toBe(false);

      const enter = { kind: 'key', key: 'Enter' } as const;
      for (const attemptsRemaining of [2, 1, 0]) {
        expect(await client.press(enter, always)).toMatchObject({
          sent: true,
          allowance: { attemptsRemaining },
        });
      }
      expect(await client.press(enter, always)).toMatchObject({ sent: false });
      expect(await client.press({ kind: 'text', text: 'a' }, always)).toMatchObject({
        sent: false,
        allowance: { attemptsRemaining: 0 },
      });
      expect(ended).toBe(false);

      const id = powershell('(Get-Process -Id $PID).SessionId');
      const task = 'EnsoLockE2eUnlock';
      const made = run(
        'schtasks.exe',
        '/create',
        '/f',
        '/tn',
        task,
        '/ru',
        'SYSTEM',
        '/sc',
        'once',
        '/st',
        '00:00',
        '/tr',
        `cmd.exe /c tsdiscon ${id} & ping -n 4 127.0.0.1 & tscon ${id} /dest:console`
      );
      console.log(made.text, run('schtasks.exe', '/run', '/tn', task).text);
      onTestFinished(() => void run('schtasks.exe', '/delete', '/f', '/tn', task));
      await until('the picture to stop', () => ended);
      const seen = frames.length;
      expect(await client.press({ kind: 'text', text: 'x' }, always)).toEqual({ sent: false });
      await sleep(2_000);
      expect(frames.length).toBe(seen);
      // 接回来的会话是解锁的，次数清零
      await sleep(8_000);
      console.log(run('schtasks.exe', '/query', '/tn', task, '/v', '/fo', 'list').text);
      console.log(run('query.exe', 'user').text);
      expect(run('reg.exe', 'query', KEY, '/v', 'Attempts').text).toMatch(/ 0 0 \d+/);
    });

    it('turning the switch off removes the service, the files, the registry key and the pipe', async () => {
      expect(await setup()?.change(true)).toEqual({ ok: true });
      expect(await pipeCode()).toBe('connected');
      expect(await setup()?.change(false)).toEqual({ ok: true });
      expect(installed()).toEqual(NOTHING);
      expect(await pipeCode()).toBe('ENOENT');
      // 再关一次也不报错
      expect(await setup()?.change(false)).toEqual({ ok: true });
    });
  }
);
