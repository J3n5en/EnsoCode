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

    it('ignores a manifest and a .local folder planted next to the installer', () => {
      const names = ['wtsapi32', 'dxgi', 'd3d11', 'bcrypt'];
      const manifest = `${exe}.manifest`;
      const local = `${exe}.local`;
      const files = names.map((name) => `<file name="${name}.dll"/>`).join('');
      writeFileSync(
        manifest,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">${files}</assembly>`
      );
      mkdirSync(local);
      const planted = names.flatMap((name) => [
        path.join(path.dirname(exe), `${name}.dll`),
        path.join(local, `${name}.dll`),
      ]);
      for (const file of planted) writeFileSync(file, 'not a dll');
      try {
        expect(run(exe, 'version')).toMatchObject({
          code: 0,
          text: expect.stringContaining('protocol 1'),
        });
      } finally {
        for (const file of [...planted, manifest]) rmSync(file);
        rmSync(local, { recursive: true });
      }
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

    // 这台机器的控制台会话真的登录着，所以能真锁屏、真输密码。系统是 Windows Server 2022，不等于 Win11
    it('locks this computer, shows the lock screen, and unlocks it by typing the password', async ({
      onTestFinished,
    }) => {
      onTestFinished(printServiceLog);
      const shots = process.env.ENSO_WIN_LOCK_SHOTS;
      const password = `Zq7!${Math.random().toString(36).slice(2, 10)}Ab#`;
      expect(run('net.exe', 'user', process.env.USERNAME ?? '', password).code).toBe(0);
      console.log(
        run('query.exe', 'user').text,
        run(
          'reg.exe',
          'query',
          'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System'
        ).text
      );
      run('reg.exe', 'delete', KEY, '/v', 'Attempts', '/f');
      // 服务器版默认要先按 Ctrl+Alt+Del 才出密码框，Win11 默认不用
      const policy = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System';
      run('reg.exe', 'add', policy, '/v', 'DisableCAD', '/t', 'REG_DWORD', '/d', '1', '/f');
      expect(await setup()?.change(true)).toEqual({ ok: true });

      const client = new LockServiceClient();
      expect(await client.state()).toBe('ready');
      const frames: Array<{ at: number; data: string }> = [];
      let ended = 0;
      let last = '';
      const show = () =>
        client.createPreview().start(
          { sessionId: 's', maxWidth: 1280, maxHeight: 800, quality: 80 },
          {
            onFrame: (frame) => {
              if (shots && frame.data !== last) {
                const name = `change-${String(frames.length).padStart(3, '0')}.jpg`;
                writeFileSync(path.join(shots, name), Buffer.from(frame.data, 'base64'));
              }
              frames.push({ at: Date.now(), data: frame.data });
              last = frame.data;
            },
            onUnavailable: () => {
              ended = Date.now();
            },
          }
        );
      const until = async (what: string, ok: () => boolean, ms = 15_000) => {
        const end = Date.now() + ms;
        while (!ok()) {
          if (Date.now() > end) throw new Error(`timed out: ${what}`);
          await sleep(20);
        }
      };
      const shot = (name: string) => {
        if (shots) writeFileSync(path.join(shots, `${name}.jpg`), Buffer.from(last, 'base64'));
      };
      const press = async (command: Parameters<LockServiceClient['press']>[0]) => {
        const result = await client.press(command, () => true);
        await sleep(60);
        return result;
      };

      show();
      run('rundll32.exe', 'user32.dll,LockWorkStation');
      await until('the first picture', () => frames.length > 0);
      await sleep(3_000);
      shot('1-locked');
      const perSecond = frames.filter((f) => f.at > Date.now() - 3_000).length / 3;
      console.log(`pictures per second on the cover: ${perSecond}`);
      expect(perSecond).toBeGreaterThan(0.5);

      // 掀开封面的那个键也是用户自己按的
      expect(await press({ kind: 'key', key: 'space' })).toMatchObject({ sent: true });
      await sleep(3_000);
      shot('2-uncovered');
      // 退格不会提交，隔几秒按一次，免得退回封面
      for (let i = 0; i < 12; i += 1) {
        await press({ kind: 'key', key: 'Backspace' });
        await sleep(5_000);
      }
      shot('2-password');
      const empty = last;
      // 掀封面的空格若已落进密码框，先清掉
      await press({ kind: 'key', key: 'a', modifiers: ['ctrl'] });
      await press({ kind: 'key', key: 'Backspace' });
      for (const text of 'wrong') {
        expect(await press({ kind: 'text', text })).toMatchObject({ sent: true });
      }
      await sleep(1_500);
      shot('3-typed');
      expect(last).not.toBe(empty);
      expect(await press({ kind: 'key', key: 'Enter' })).toMatchObject({
        sent: true,
        allowance: { attemptsRemaining: 2 },
      });
      await sleep(4_000);
      shot('4-wrong');
      expect(ended, 'a wrong password must not end the picture').toBe(0);
      // 「密码不正确」要先确定才回到密码框；这次回车也算一次
      expect(await press({ kind: 'key', key: 'Enter' })).toMatchObject({
        sent: true,
        allowance: { attemptsRemaining: 1 },
      });
      await sleep(3_000);
      shot('5-again');

      for (const text of password) {
        expect(await press({ kind: 'text', text })).toMatchObject({ sent: true });
      }
      shot('6-password-typed');
      await press({ kind: 'key', key: 'Enter' });
      // 解锁后马上再按：不许送到桌面
      const late: boolean[] = [];
      await until('the unlock', () => {
        void client.press({ kind: 'text', text: 'x' }, () => true).then((r) => late.push(r.sent));
        return ended > 0;
      });
      const seen = frames.length;
      await sleep(2_000);
      expect(frames.length).toBe(seen);
      expect(await client.press({ kind: 'text', text: 'x' }, () => true)).toEqual({ sent: false });
      console.log(`frames ${seen}, keys right after Enter: ${JSON.stringify(late)}`);
      // 真解锁了，次数清零
      expect(run('reg.exe', 'query', KEY, '/v', 'Attempts').text).toMatch(/ 0 0 \d+/);
      client.keepConnected(false);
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
