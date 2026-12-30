/**
 * 在真实 Windows 上装、攻击、卸载锁屏服务。会改系统，所以只在 CI 的一次性机器上跑：
 * 管理员权限 + ENSO_WIN_LOCK_E2E=1，先用 scripts/build-win-lock-service.mjs 编译。
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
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
import { watchScreenLock } from '../screenLock';
import { LockServiceClient } from './client';
import {
  connectNative,
  holdFile,
  isInstalledService,
  type NativePipe,
  startInstalledService,
} from './pipe';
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
const KOFFI = path.join(ROOT, 'node_modules/koffi');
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
      // 没人连着时服务会自己退出
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') await startInstalledService();
      await sleep(50);
    }
  }
}
const processes = () =>
  (
    run('tasklist.exe', '/fi', 'imagename eq enso-lock-screen.exe', '/nh').text.match(
      /enso-lock/g
    ) ?? []
  ).length;
async function gone(ms = 20_000): Promise<number> {
  const began = Date.now();
  while (processes() > 0) {
    if (Date.now() - began > ms) throw new Error('enso-lock-screen.exe is still running');
    await sleep(250);
  }
  return Date.now() - began;
}

/** 扮演 EnsoCode 的独立进程：启动服务、连上、打招呼，把结果写进文件，然后一直连着 */
const HOLDER = `
const koffi = require(process.argv[2]);
const fs = require('fs');
const out = (text) => fs.appendFileSync(process.argv[3], text + '\\n');
const k = koffi.load('kernel32.dll'), a = koffi.load('advapi32.dll');
const open = k.func('intptr __stdcall CreateFileW(str16 n, uint32 a, uint32 s, void *p, uint32 d, uint32 f, intptr t)');
const write = k.func('int __stdcall WriteFile(intptr f, void *b, uint32 n, void *w, void *o)');
const read = k.func('int __stdcall ReadFile(intptr f, void *b, uint32 n, void *r, void *o)');
const last = k.func('uint32 __stdcall GetLastError()');
const scm = a.func('intptr __stdcall OpenSCManagerW(void *m, void *d, uint32 a)');
const svc = a.func('intptr __stdcall OpenServiceW(intptr m, str16 n, uint32 a)');
const start = a.func('int __stdcall StartServiceW(intptr s, uint32 n, void *v)');
const manager = scm(null, null, 1);
let tries = 0;
(function connect() {
  const pipe = Number(open(${JSON.stringify(LOCK_SERVICE_PIPE)}, 0x12019b, 0, null, 3, 0x110000, 0));
  if (pipe !== -1) {
    const n = Buffer.alloc(4), hello = Buffer.from('${encodeHello().toString('hex')}', 'hex'), reply = Buffer.alloc(8);
    write(pipe, hello, hello.length, n, null);
    read(pipe, reply, 8, n, null);
    out('hello ' + reply.toString('hex'));
    process.stdin.on('end', () => process.exit(0)).resume();
    return setInterval(() => {}, 1000);
  }
  const code = last();
  if (tries++ > 60) return out('gave up ' + code), process.exit(1);
  if (code === 2) {
    const s = svc(manager, '${SERVICE}', 0x10);
    if (!s) return out('cannot open the service ' + last()), process.exit(1);
    start(s, 0, null);
  }
  setTimeout(connect, 200);
})();
`;
const ACCEPTED = '0400000081040000';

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
        expect(text).toContain('protocol 4');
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
      expect(config).toContain('DEMAND_START');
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
        if (!sent && events[0]?.kind === 'hello' && events[0].answer === 'ready') {
          sent = true;
          pipe.write(encodeStart({ maxWidth: 1920, maxHeight: 1200, quality: 80 }));
          pipe.write(encodeKey(1, { kind: 'text', text: 'a' }) as Buffer);
        }
        await sleep(50);
      }
      pipe.close();
      console.log('unlocked session:', JSON.stringify(events));
      expect(events[0]).toMatchObject({ kind: 'hello', protocol: 4 });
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
      expect(run('sc.exe', 'query', SERVICE).text).not.toMatch(/WIN32_EXIT_CODE\s+: [1-9]/);
    });

    const holder = async (name: string) => {
      const script = path.join(dir, 'holder.cjs');
      const out = path.join(dir, `${name}.txt`);
      writeFileSync(script, HOLDER);
      rmSync(out, { force: true });
      const child = spawn(process.execPath, [script, KOFFI, out], {
        stdio: ['pipe', 'ignore', 'inherit'],
      });
      await fileSays(out, 'hello');
      expect(readFileSync(out, 'utf8')).toContain(ACCEPTED);
      return child;
    };
    const fileSays = async (file: string, text: string, ms = 30_000) => {
      const end = Date.now() + ms;
      while (!existsSync(file) || !readFileSync(file, 'utf8').includes(text)) {
        if (Date.now() > end) throw new Error(`${path.basename(file)} never said ${text}`);
        await sleep(100);
      }
    };

    it.each(['quits', 'is killed'])(
      'leaves by itself after EnsoCode %s, and starts again with it',
      async (how) => {
        const child = await holder('first');
        // 连着的时候一直在，超过没人时的宽限也不走
        await sleep(13_000);
        expect(running()).toBe(true);
        if (how === 'quits') child.stdin?.end();
        else child.kill('SIGKILL');
        const took = await gone();
        console.log(`process gone ${took} ms after EnsoCode ${how}`);
        expect(run('sc.exe', 'qc', SERVICE).text).toContain('DEMAND_START');
        expect(run('sc.exe', 'query', SERVICE).text).toMatch(/STOPPED/);
        const again = await holder('again');
        expect(running()).toBe(true);
        // 刚退出就马上重开
        again.kill('SIGKILL');
        const quick = await holder('quick');
        await sleep(12_000);
        expect(running()).toBe(true);
        quick.kill('SIGKILL');
        await gone();
      }
    );

    it('EnsoCode starting in the very moment the service leaves still gets through', async () => {
      const child = await holder('leaving');
      child.kill('SIGKILL');
      // 在它退出的前后反复撞
      for (const wait of [9_700, 9_900, 10_000, 10_100, 10_300]) {
        await sleep(wait);
        const client = new LockServiceClient();
        expect(await client.state(), `after ${wait} ms`).toBe('ready');
        client.keepConnected(false);
      }
      await gone();
    });

    it('the same user without administrator rights can start it, but not change, stop or replace it', async () => {
      await gone();
      const out = path.join(dir, 'plain.txt');
      const held = path.join(dir, 'plain-holder.txt');
      const squat = path.join(dir, 'squat.cjs');
      writeFileSync(path.join(dir, 'holder.cjs'), HOLDER);
      writeFileSync(
        squat,
        `const s = require('net').createServer();
         s.on('error', (e) => { console.log('squat ' + e.code); });
         const free = require('net').createServer();
         free.listen('\\\\\\\\.\\\\pipe\\\\enso-e2e-free', () => { console.log('ordinary name ok'); free.close(); });
         s.listen(${JSON.stringify(LOCK_SERVICE_PIPE)}, () => { console.log('squat succeeded'); s.close(); });`
      );
      const node = `"${process.execPath}"`;
      const batch = path.join(dir, 'plain.cmd');
      const step = (name: string, command: string) =>
        `echo == ${name} >> "${out}"\r\n${command} >> "${out}" 2>&1\r\necho exit %errorlevel% >> "${out}"\r\n`;
      writeFileSync(
        batch,
        [
          step('whoami', 'C:\\Windows\\System32\\whoami.exe /groups'),
          // 服务没在运行时，抢不到它的管道名
          step('squat', `${node} "${squat}"`),
          step('config', `sc.exe config ${SERVICE} start= auto`),
          step('binpath', `sc.exe config ${SERVICE} binPath= C:\\Windows\\System32\\cmd.exe`),
          step('failure', `sc.exe failure ${SERVICE} reset= 0 command= cmd.exe actions= run/0`),
          step('sdset', `sc.exe sdset ${SERVICE} D:(A;;GA;;;WD)`),
          step('delete', `sc.exe delete ${SERVICE}`),
          step('registry', `reg.exe add ${KEY} /v Attempts /t REG_SZ /d "0 0 1 0" /f`),
          step(
            'file',
            `copy /y C:\\Windows\\System32\\cmd.exe "${INSTALLED}\\enso-lock-screen.exe"`
          ),
          `start "" /b ${node} "${path.join(dir, 'holder.cjs')}" "${KOFFI}" "${held}" < nul\r\n`,
          'ping -n 4 127.0.0.1 > nul\r\n',
          step('stop', `sc.exe stop ${SERVICE}`),
          step('query', `sc.exe query ${SERVICE}`),
          `echo == done >> "${out}"\r\n`,
        ].join('')
      );
      const launched = run('runas.exe', '/trustlevel:0x20000', `cmd.exe /c "${batch}"`);
      console.log(launched.text);
      await fileSays(out, '== done', 60_000);
      const text = readFileSync(out, 'utf8');
      console.log(text.slice(text.indexOf('== squat')));
      const part = (name: string) => text.split(`== ${name}`)[1].split('\n== ')[0];
      // 先确认真的没有管理员权限
      expect(part('whoami')).toMatch(/S-1-5-32-544.*deny/i);
      // Node 把「拒绝访问」报成 EADDRINUSE；此时服务没在运行，普通名字也建得成，所以拦下它的是受保护的前缀
      expect(part('squat')).toMatch(/squat (EACCES|EADDRINUSE)/);
      expect(part('squat')).toContain('ordinary name ok');
      expect(part('squat')).not.toContain('succeeded');
      for (const name of ['config', 'binpath', 'failure', 'sdset', 'delete', 'stop']) {
        expect(part(name), name).toMatch(/FAILED 5/);
      }
      expect(part('registry')).toContain('exit 1');
      expect(part('file')).toContain('exit 1');
      // 没有弹 UAC 就拉起来了，也通过了校验
      expect(readFileSync(held, 'utf8')).toContain(ACCEPTED);
      expect(part('query')).toContain('RUNNING');
      expect(run('sc.exe', 'qc', SERVICE).text).toContain('DEMAND_START');
      await gone(60_000);
    });

    it('installing over an old test build replaces its start type and permissions', async () => {
      // 旧测试版：开机自启，谁都能查、只有管理员能启动
      const old =
        'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)';
      expect(run('sc.exe', 'config', SERVICE, 'start=', 'auto').code).toBe(0);
      expect(run('sc.exe', 'sdset', SERVICE, old).code).toBe(0);
      expect(await setup()?.change(true)).toEqual({ ok: true });
      expect(run('sc.exe', 'qc', SERVICE).text).toContain('DEMAND_START');
      // 后半段是审计规则，不是权限
      const access = run('sc.exe', 'sdshow', SERVICE).text.split('S:')[0];
      const user = powershell('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
      // CC 查配置、LC 查状态、RP 启动；sdshow 把内置 Administrator 写成 LA
      expect(access).toMatch(new RegExp(`\\(A;;CCLCRP;;;(${user}|LA)\\)`));
      expect(access).not.toMatch(/;;;(IU|SU|WD|AU|BU)\)/);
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
        '3 99999999999999 999 0',
        '/f'
      );
      expect(await setup()?.change(true)).toEqual({ ok: true });
      powershell(`Restart-Service ${SERVICE}`);
      expect(run('reg.exe', 'query', KEY, '/v', 'Attempts').text).toContain(
        '3 99999999999999 999 0'
      );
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
        const client = new LockServiceClient(undefined, undefined, 1_000);
        expect(await client.state()).toBe('untrusted');
        expect(await client.press({ kind: 'text', text: 'a' }, () => true)).toEqual({
          sent: false,
        });
        await sleep(500);
        expect(connections).toBeGreaterThan(0);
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
      const show = () =>
        client.createPreview().start(
          { sessionId: 's', maxWidth: 1280, maxHeight: 800, quality: 80 },
          {
            onFrame: (frame) => frames.push(frame.data),
            onUnavailable: () => {
              ended = true;
            },
          }
        );
      show();
      const until = async (what: string, ok: () => boolean, ms = 20_000) => {
        const end = Date.now() + ms;
        while (!ok()) {
          if (Date.now() > end) throw new Error(`timed out: ${what}`);
          await sleep(20);
        }
      };
      run('rundll32.exe', 'user32.dll,LockWorkStation');
      await until('the first picture', () => frames.length > 0);
      const monitor = new EventEmitter();
      const locks: boolean[] = [];
      const watcher = watchScreenLock((locked) => locks.push(locked), { monitor });
      onTestFinished(() => void monitor.emit('unlock-screen'));
      watcher.refreshBeforeStart();
      expect(locks).toEqual([true]);
      await sleep(3_000);
      expect(locks).toEqual([true]);
      const cover = frames.at(-1);
      expect(frames.length).toBeGreaterThan(2);

      const always = () => true;
      const space = await client.press({ kind: 'key', key: 'space' }, () => locks.at(-1) === true);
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

      // 锁屏途中服务断一下：画面自己接回来，用完的次数没有清零
      client.keepConnected(true);
      const before = frames.length;
      powershell(`Restart-Service ${SERVICE} -Force`);
      await until('the picture to come back', () => frames.length > before + 2);
      expect(ended).toBe(false);
      expect(await client.press(enter, always)).toMatchObject({
        sent: false,
        allowance: { attemptsRemaining: 0 },
      });

      // 锁着屏时 EnsoCode 没了：服务和 SYSTEM worker 都要走
      expect(processes()).toBe(2);
      client.keepConnected(false);
      const left = await gone();
      console.log(`service and worker gone after ${left} ms`);
      expect(run('reg.exe', 'query', KEY, '/v', 'Attempts').text).toMatch(/ 3 [1-9]\d+ \d+ 0/);

      // 再拉起来照样拒绝
      ended = false;
      show();
      const again = frames.length;
      await until('the picture after starting again', () => frames.length > again);
      expect(await client.press(enter, always)).toMatchObject({
        sent: false,
        allowance: { attemptsRemaining: 0 },
      });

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
      expect(locks).toEqual([true, false]);
      console.log(run('schtasks.exe', '/query', '/tn', task, '/v', '/fo', 'list').text);
      console.log(run('query.exe', 'user').text);
      expect(run('reg.exe', 'query', KEY, '/v', 'Attempts').text).toMatch(/ 0 0 \d+ 0/);
    });

    it('turning the switch off removes the service, the files, the registry key and the pipe', async () => {
      expect(await setup()?.change(true)).toEqual({ ok: true });
      expect(await pipeCode()).toBe('connected');
      // EnsoCode 正开着、会自动重连时关掉，也不能被它又拉起来
      const client = new LockServiceClient();
      client.keepConnected(true);
      expect(await client.state()).toBe('ready');
      expect(await setup()?.change(false)).toEqual({ ok: true });
      expect(installed()).toEqual(NOTHING);
      expect(await pipeCode()).toBe('ENOENT');
      expect(processes()).toBe(0);
      expect(await client.state()).toBe('missing');
      client.keepConnected(false);
      // 再关一次也不报错
      expect(await setup()?.change(false)).toEqual({ ok: true });
    });
  }
);
