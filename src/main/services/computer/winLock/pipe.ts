import { Duplex } from 'node:stream';
import { LOCK_SERVICE_PIPE } from './protocol';

type NativeFunction = ((...args: unknown[]) => unknown) & {
  async(...args: unknown[]): void;
};

interface KoffiApi {
  load(path: string): { func(signature: string): NativeFunction };
  decode(from: unknown, type: unknown, length?: number): unknown;
  struct(fields: Record<string, string>): unknown;
}

/** 管道另一头是谁：由 Windows 告诉我们，不听对方自己说 */
export interface PipeServerFacts {
  /** 管道对象的属主 SID。普通程序建的管道没法写成 SYSTEM */
  pipeOwner: string;
  /** 建这条管道的进程 */
  pipePid: number;
  /** 服务管理器里登记的锁屏服务；登记它要管理员权限 */
  service: { running: boolean; pid: number; account: string; command: string };
  programFiles: string;
}

const SYSTEM_SID = 'S-1-5-18';
const SERVICE_NAME = 'EnsoCodeLockScreen';

/** 是已安装的那个服务才返回 true；说不准的一律不是 */
export function isInstalledService(facts: PipeServerFacts): boolean {
  const { pipeOwner, pipePid, service, programFiles } = facts;
  const expected = `"${programFiles}\\EnsoCode Lock Screen\\enso-lock-screen.exe" service`;
  return (
    pipeOwner === SYSTEM_SID &&
    pipePid > 0 &&
    service.running &&
    service.pid === pipePid &&
    service.account.toLowerCase() === 'localsystem' &&
    /^[a-z]:\\/i.test(programFiles) &&
    service.command.toLowerCase() === expected.toLowerCase()
  );
}

export type PipeErrorCode = 'ENOENT' | 'EBUSY' | 'EACCES' | 'EUNTRUSTED' | 'EIO';

export function pipeError(code: PipeErrorCode): NodeJS.ErrnoException {
  return Object.assign(new Error(`Lock screen service pipe: ${code}`), { code });
}

export interface NativePipe {
  facts(): PipeServerFacts;
  /** 没有数据时返回 null；断开时抛错 */
  read(): Buffer | null;
  write(data: Buffer): void;
  close(): void;
}

const BUSY_POLL_MS = 15;
const IDLE_POLL_MS = 500;
const IDLE_AFTER_MS = 2_000;

/**
 * 不用 net.connect：它拿不到句柄，没法核实对端。
 * 核实和收发用同一个句柄，所以核实之后换不了人；核实通过之前一个字节都不写。
 */
export function openLockServicePipe(
  connect: (name: string) => Promise<NativePipe> = connectNative
): Duplex {
  let pipe: NativePipe | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeAt = 0;
  const poll = (stream: Duplex) => {
    if (!pipe || stream.destroyed) return;
    try {
      for (let data = pipe.read(); data; data = pipe.read()) {
        activeAt = Date.now();
        stream.push(data);
        if (stream.destroyed) return;
      }
    } catch {
      stream.destroy();
      return;
    }
    const idle = Date.now() - activeAt > IDLE_AFTER_MS;
    timer = setTimeout(() => poll(stream), idle ? IDLE_POLL_MS : BUSY_POLL_MS);
  };
  const stream: Duplex = new Duplex({
    construct(done) {
      connect(LOCK_SERVICE_PIPE)
        .then((opened) => {
          pipe = opened;
          if (!isInstalledService(opened.facts())) throw pipeError('EUNTRUSTED');
          activeAt = Date.now();
          poll(stream);
          done();
        })
        .catch((error: Error) => done('code' in error ? error : pipeError('EUNTRUSTED')));
    },
    read() {},
    write(chunk: Buffer, _encoding, done) {
      try {
        pipe?.write(chunk);
        activeAt = Date.now();
        clearTimeout(timer);
        timer = setTimeout(() => poll(stream), BUSY_POLL_MS);
        done();
      } catch {
        done(pipeError('EIO'));
      }
    },
    destroy(error, done) {
      clearTimeout(timer);
      pipe?.close();
      pipe = null;
      done(error);
    },
  });
  return stream;
}

const FILE_SHARE_READ = 1;
const OPEN_EXISTING = 3;
const GENERIC_READ = 0x8000_0000;
/** 读、写、读权限信息，但不含「新建管道实例」；服务只放行这些 */
const PIPE_ACCESS = 0x0012_019b;
const SECURITY_IDENTIFICATION = 0x0011_0000;
const SE_KERNEL_OBJECT = 6;
const OWNER_INFORMATION = 1;
const SERVICE_RUNNING = 4;
const SERVICE_START = 0x10;
const PROGRAM_FILES = Buffer.from('b6635e90bfc14e49b29c65b732d3d21a', 'hex');

type Native = Awaited<ReturnType<typeof loadNative>>;
let native: Promise<Native> | undefined;

async function loadNative() {
  const koffi = (await import('koffi')).default as unknown as KoffiApi;
  const kernel32 = koffi.load('kernel32.dll');
  const advapi32 = koffi.load('advapi32.dll');
  const shell32 = koffi.load('shell32.dll');
  const ole32 = koffi.load('ole32.dll');
  const createFile = kernel32.func(
    'intptr __stdcall CreateFileW(str16 name, uint32 access, uint32 share, void *security, uint32 disposition, uint32 flags, intptr template)'
  );
  const lastError = kernel32.func('uint32 __stdcall GetLastError()');
  const closeHandle = kernel32.func('int __stdcall CloseHandle(intptr handle)');
  const localFree = kernel32.func('void * __stdcall LocalFree(void *memory)');
  const peek = kernel32.func(
    'int __stdcall PeekNamedPipe(intptr pipe, void *data, uint32 size, void *read, void *available, void *left)'
  );
  const readFile = kernel32.func(
    'int __stdcall ReadFile(intptr file, void *data, uint32 size, void *read, void *overlapped)'
  );
  const writeFile = kernel32.func(
    'int __stdcall WriteFile(intptr file, void *data, uint32 size, void *written, void *overlapped)'
  );
  const serverPid = kernel32.func(
    'int __stdcall GetNamedPipeServerProcessId(intptr pipe, void *pid)'
  );
  const securityInfo = advapi32.func(
    'uint32 __stdcall GetSecurityInfo(intptr handle, int type, uint32 what, _Out_ void **owner, void *group, void *dacl, void *sacl, _Out_ void **descriptor)'
  );
  const sidToText = advapi32.func(
    'int __stdcall ConvertSidToStringSidW(void *sid, _Out_ void **text)'
  );
  const openManager = advapi32.func(
    'intptr __stdcall OpenSCManagerW(void *machine, void *database, uint32 access)'
  );
  const openService = advapi32.func(
    'intptr __stdcall OpenServiceW(intptr manager, str16 name, uint32 access)'
  );
  const startService = advapi32.func(
    'int __stdcall StartServiceW(intptr service, uint32 count, void *args)'
  );
  const closeService = advapi32.func('int __stdcall CloseServiceHandle(intptr handle)');
  const serviceStatus = advapi32.func(
    'int __stdcall QueryServiceStatusEx(intptr service, int level, void *data, uint32 size, void *needed)'
  );
  const serviceConfig = advapi32.func(
    'int __stdcall QueryServiceConfigW(intptr service, void *data, uint32 size, void *needed)'
  );
  const knownFolder = shell32.func(
    'int32 __stdcall SHGetKnownFolderPath(void *id, uint32 flags, void *token, _Out_ void **path)'
  );
  const freeTask = ole32.func('void __stdcall CoTaskMemFree(void *memory)');
  const SERVICE_CONFIG = koffi.struct({
    type: 'uint32',
    start: 'uint32',
    errorControl: 'uint32',
    command: 'str16',
    group: 'str16',
    tag: 'uint32',
    dependencies: 'void *',
    account: 'str16',
    title: 'str16',
  });

  const check = (ok: unknown) => {
    if (!ok) throw pipeError('EUNTRUSTED');
  };
  /** 系统分配的一段宽字符，读完就还回去 */
  const takeText = (call: (out: unknown[]) => unknown, free: NativeFunction): string => {
    const out: unknown[] = [null];
    check(call(out));
    const text = koffi.decode(out[0], 'char16_t', -1) as string;
    free(out[0]);
    return text;
  };

  function open(name: string, access: number, share: number, flags: number): number {
    const handle = Number(createFile(name, access, share, null, OPEN_EXISTING, flags, 0));
    if (handle !== -1) return handle;
    const code = Number(lastError());
    if (code === 2) throw pipeError('ENOENT');
    if (code === 5) throw pipeError('EACCES');
    throw pipeError(code === 231 ? 'EBUSY' : 'EIO');
  }

  function ownerOf(handle: number): string {
    const owner: unknown[] = [null];
    const descriptor: unknown[] = [null];
    const failed = securityInfo(
      handle,
      SE_KERNEL_OBJECT,
      OWNER_INFORMATION,
      owner,
      null,
      null,
      null,
      descriptor
    );
    check(Number(failed) === 0);
    try {
      return takeText((out) => sidToText(owner[0], out), localFree);
    } finally {
      localFree(descriptor[0]);
    }
  }

  function registeredService(): PipeServerFacts['service'] {
    const manager = Number(openManager(null, null, 1));
    check(manager);
    const service = Number(openService(manager, SERVICE_NAME, 1 | 4));
    try {
      check(service);
      const needed = Buffer.alloc(4);
      const status = Buffer.alloc(36);
      check(serviceStatus(service, 0, status, status.length, needed));
      const config = Buffer.alloc(8 * 1024);
      check(serviceConfig(service, config, config.length, needed));
      const { command, account } = koffi.decode(config, SERVICE_CONFIG) as {
        command: string;
        account: string;
      };
      return {
        running: status.readUInt32LE(4) === SERVICE_RUNNING,
        pid: status.readUInt32LE(28),
        command,
        account,
      };
    } finally {
      if (service) closeService(service);
      closeService(manager);
    }
  }

  return {
    async startService(): Promise<'started' | 'missing' | 'refused'> {
      const manager = Number(openManager(null, null, 1));
      if (!manager) return 'missing';
      const service = Number(openService(manager, SERVICE_NAME, SERVICE_START));
      const code = service ? 0 : Number(lastError());
      closeService(manager);
      if (!service) return code === 5 ? 'refused' : 'missing';
      // 正在运行或正在退出也算：有没有起来看管道通不通，调用方会接着重试
      await new Promise<void>((resolve) => startService.async(service, 0, null, () => resolve()));
      closeService(service);
      return 'started';
    },
    open,
    close: (handle: number) => void closeHandle(handle),
    programFiles(): string {
      // 不读 %ProgramFiles%：环境变量谁都能改
      return takeText((out) => Number(knownFolder(PROGRAM_FILES, 0, null, out)) === 0, freeTask);
    },
    facts(handle: number): PipeServerFacts {
      const pid = Buffer.alloc(4);
      check(serverPid(handle, pid));
      return {
        pipeOwner: ownerOf(handle),
        pipePid: pid.readUInt32LE(0),
        service: registeredService(),
        // 不读 %ProgramFiles%：环境变量谁都能改
        programFiles: takeText(
          (out) => Number(knownFolder(PROGRAM_FILES, 0, null, out)) === 0,
          freeTask
        ),
      };
    },
    read(handle: number): Buffer | null {
      const count = Buffer.alloc(4);
      if (!peek(handle, null, 0, null, count, null)) throw pipeError('EIO');
      const available = count.readUInt32LE(0);
      if (available === 0) return null;
      const data = Buffer.alloc(available);
      if (!readFile(handle, data, available, count, null)) throw pipeError('EIO');
      return data.subarray(0, count.readUInt32LE(0));
    },
    write(handle: number, data: Buffer): void {
      const count = Buffer.alloc(4);
      const ok = writeFile(handle, data, data.length, count, null);
      if (!ok || count.readUInt32LE(0) !== data.length) throw pipeError('EIO');
    },
  };
}

/** 返回已安装的系统增强服务可执行文件路径；不信任 %ProgramFiles% 环境变量 */
export async function getInstalledServiceExePath(): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  try {
    native ??= loadNative();
    const programFiles = (await native).programFiles();
    if (!/^[a-z]:\\/i.test(programFiles)) return null;
    return `${programFiles}\\EnsoCode Lock Screen\\enso-lock-screen.exe`;
  } catch {
    return null;
  }
}

/** 启动已安装的服务。安装时给了这个用户启动它的权限，所以不弹 UAC */
export async function startInstalledService(): Promise<'started' | 'missing' | 'refused'> {
  native ??= loadNative();
  return (await native).startService();
}

export async function connectNative(name: string): Promise<NativePipe> {
  native ??= loadNative();
  const api = await native;
  const handle = api.open(name, PIPE_ACCESS, 0, SECURITY_IDENTIFICATION);
  return {
    facts: () => api.facts(handle),
    read: () => api.read(handle),
    write: (data) => api.write(handle, data),
    close: () => api.close(handle),
  };
}

/** 占住文件：放手之前谁都不能改、删、改名它，也不能改名它所在的目录 */
export async function holdFile(path: string): Promise<() => void> {
  native ??= loadNative();
  const api = await native;
  const handle = api.open(path, GENERIC_READ, FILE_SHARE_READ, 0);
  return () => api.close(handle);
}
