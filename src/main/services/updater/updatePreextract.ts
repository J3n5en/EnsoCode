import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { compareReleaseVersions } from '@shared/updater/releaseVersion';
import { app } from 'electron';

/**
 * Windows 安装包的「后台预解压」（方案 A 的应用侧，安装器侧见 PR #1085）。
 *
 * 新版下载完成后，等应用空闲一段时间再静默跑一次
 * `EnsoCode-Setup-<version>.exe --enso-preextract /S`：安装器把 7z 解到 `$INSTDIR` 旁边的
 * `.staged-{GUID}` 并校验，通过后原子写下 `%LOCALAPPDATA%\enso-code-updater\stage.json`。
 * 用户点重启时正式安装器认这份记录，直接改名就位，省掉解压。
 *
 * 本模块只负责「什么时候跑、怎么收尾」：任何失败只记日志，绝不碰更新状态；
 * 清理只认 `stage.json` 指名的精确路径，绝不按前缀扫目录。
 */
export const PREEXTRACT_FLAGS = ['--enso-preextract', '/S'] as const;
/** 应用空闲后再等这么久才动磁盘：不抢用户正在做的前台 I/O */
export const PREEXTRACT_IDLE_DELAY_MS = 90_000;
/** 退出/安装前等预解压的上限：刚好跑完就能直接吃到预解压产物 */
export const PREEXTRACT_QUIT_WAIT_MS = 3_000;
/** 与 electron-updater 的缓存目录同名同级（installer.nsh 的 ENSO_STAGE_DIR） */
export const PREEXTRACT_STAGE_DIR = 'enso-code-updater';
export const PREEXTRACT_STAGE_FILE = 'stage.json';

const STAGED_MARK = '.staged-';
const STAGED_GUID = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i;
const win32 = path.win32;

export interface PreextractChild {
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  kill(): boolean;
}

export interface PreextractFs {
  readFile(file: string): Promise<string>;
  removeTree(dir: string): Promise<void>;
  removeFile(file: string): Promise<void>;
}

export interface PreextractHost {
  onBeforeQuit(listener: (event: { preventDefault: () => void }) => void): void;
  quit(): void;
}

export interface PreextractDeps {
  platform: NodeJS.Platform;
  appVersion(): string;
  /** 打包后是安装目录里的 EnsoCode.exe：解压目录与 stage.json 都以它为准 */
  execPath: string;
  localAppData: string | undefined;
  spawn(
    command: string,
    args: string[],
    options: { windowsHide: boolean; stdio: 'ignore' }
  ): PreextractChild;
  fs: PreextractFs;
  host: PreextractHost;
  log?(message: string): void;
  idleDelayMs?: number;
  quitWaitMs?: number;
}

export interface PreextractIdleState {
  windowFocused: boolean;
  userActive: boolean;
}

export interface StageRecord {
  version: string;
  dir: string;
}

/** 安装器写的清单：只认字符串 version 与绝对路径 dir，其余字段只作参考 */
export function parseStageRecord(raw: string): StageRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { version, dir } = value as Record<string, unknown>;
  if (typeof version !== 'string' || !version.trim()) return null;
  if (typeof dir !== 'string' || !win32.isAbsolute(dir)) return null;
  return { version: version.trim(), dir };
}

/**
 * 只认安装器自己会认的那种目录：`$INSTDIR` 旁边、`<安装目录名>.staged-{GUID}`。
 * 其余一律不当成自己的，绝不删除。
 */
export function isOwnedStageDir(dir: string, execPath: string): boolean {
  if (!dir) return false;
  const installDir = win32.dirname(execPath);
  const installName = win32.basename(installDir);
  if (!installName) return false;
  if (win32.dirname(dir).toLowerCase() !== win32.dirname(installDir).toLowerCase()) return false;
  const name = win32.basename(dir);
  if (name.slice(0, installName.length).toLowerCase() !== installName.toLowerCase()) return false;
  const suffix = name.slice(installName.length);
  if (!suffix.toLowerCase().startsWith(STAGED_MARK)) return false;
  return STAGED_GUID.test(suffix.slice(STAGED_MARK.length));
}

export class UpdatePreextract {
  private readonly deps: PreextractDeps;
  private readonly idleDelayMs: number;
  private readonly quitWaitMs: number;
  /** 当前要预解压的版本；等待空闲与运行中都算 */
  private target: { version: string; installer: string } | null = null;
  private child: PreextractChild | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** 最近一次观察到的空闲状态：窗口不在前台且近期没有输入 */
  private idle = false;
  /** 每个版本只跑一次（成功、失败、已就绪都算），不重复占磁盘 */
  private readonly attempted = new Map<string, string>();
  /** 退出码 3：per-machine 安装，不再尝试 */
  private refused = false;
  private quitHoldAttached = false;
  /** 已经拦下过退出的那个子进程：同一个不重复拦，换一个新的再拦 */
  private quitHeldChild: PreextractChild | null = null;
  private quitSettling = false;
  /** 清理与记录读取串行执行：避免两处 cleanup 与新一次预解压交错 */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(deps: PreextractDeps) {
    this.deps = deps;
    this.idleDelayMs = deps.idleDelayMs ?? PREEXTRACT_IDLE_DELAY_MS;
    this.quitWaitMs = deps.quitWaitMs ?? PREEXTRACT_QUIT_WAIT_MS;
  }

  /** 下载完成：换版本时先停掉旧的、清掉旧 stage，再等空闲排新的 */
  noteDownload(version: string, installer: string | undefined): Promise<void> {
    if (this.deps.platform !== 'win32') return Promise.resolve();
    return this.quiet(() => this.planDownload(version, installer));
  }

  /** AutoUpdater 的空闲信号（focus / blur / 用户输入变化）转发过来 */
  noteIdleState(state: PreextractIdleState): void {
    this.idle = !state.windowFocused && !state.userActive;
    if (!this.idle) {
      this.clearTimer();
      return;
    }
    if (this.target && !this.child) this.arm();
  }

  /** 撤掉待重启的更新：停掉子进程与计时，不改 stage（清理由 cleanupStage 负责） */
  cancel(reason: string): void {
    this.clearTimer();
    this.stopChild(reason);
    this.target = null;
  }

  /** 按 stage.json 指名的精确路径清理；没有记录就什么也不做 */
  cleanupStage(reason: string): Promise<void> {
    if (this.deps.platform !== 'win32') return Promise.resolve();
    return this.quiet(() => this.removeStage(reason));
  }

  /** 启动时清掉过期的 stage（已经装上、比当前版本旧，或记录坏了） */
  cleanupOnStartup(): Promise<void> {
    // 不在 per-user 安装下也读一次记录：换了安装模式时别把过期记录一直留在磁盘上
    if (this.deps.platform !== 'win32') return Promise.resolve();
    return this.quiet(async () => {
      const stage = await this.readStage();
      if (stage === null) return;
      if (stage === 'invalid') {
        await this.removeRecord('corrupt record');
        return;
      }
      // 记录比当前运行的版本新：这次更新还没装，留着给安装器认领
      if (compareReleaseVersions(stage.version, this.deps.appVersion()) === 1) return;
      await this.removeStage('stale after startup', stage);
    });
  }

  /**
   * 安装 / 退出前：还在跑就先等一会儿（刚好跑完就能吃到产物），超时安全终止，
   * 不留僵尸进程、也不阻塞退出。
   */
  async settleForQuit(ms: number = this.quitWaitMs): Promise<'idle' | 'exited' | 'killed'> {
    const child = this.child;
    if (!child) return 'idle';
    const finished = new Promise<'exited'>((resolve) => {
      child.once('exit', () => resolve('exited'));
      child.once('error', () => resolve('exited'));
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), Math.max(0, ms));
      timer.unref?.();
    });
    const raced = await Promise.race([finished, timeout]);
    clearTimeout(timer);
    if (raced === 'exited') return 'exited';
    this.stopChild('quit');
    return 'killed';
  }

  /** 正常退出（autoInstallOnAppQuit）也走同一套兜底：先拦下，最多等 quitWaitMs */
  attachQuitHold(): void {
    if (this.quitHoldAttached || !this.enabled()) return;
    this.quitHoldAttached = true;
    this.deps.host.onBeforeQuit((event) => {
      const child = this.child;
      if (!child) return;
      // 正在等它收尾：继续拦，直到放行
      if (this.quitSettling) {
        event.preventDefault();
        return;
      }
      if (this.quitHeldChild === child) return;
      this.quitHeldChild = child;
      this.quitSettling = true;
      event.preventDefault();
      void this.settleForQuit().finally(() => {
        this.quitSettling = false;
        try {
          this.deps.host.quit();
        } catch (error) {
          this.log(`resume quit failed: ${messageOf(error)}`);
        }
      });
    });
  }

  isRunning(): boolean {
    return this.child !== null;
  }

  /** 还在等空闲或正在跑时的目标版本；AutoUpdater 据此决定要不要转发空闲信号 */
  pendingVersion(): string | null {
    return this.target?.version ?? null;
  }

  private async planDownload(version: string, installer: string | undefined): Promise<void> {
    const skip = this.skipReason();
    if (skip) {
      this.log(`skipped: ${skip}`);
      return;
    }
    if (this.refused) return;
    // 同一版本：等待中保持原计时，运行中不重复拉起
    if (this.target?.version === version) return;
    if (this.attempted.has(version)) return;
    if (!installer) {
      this.log(`skipped ${version}: no downloaded installer to run`);
      return;
    }

    const stage = await this.readStage();
    if (
      stage !== null &&
      stage !== 'invalid' &&
      stage.version === version &&
      isOwnedStageDir(stage.dir, this.deps.execPath)
    ) {
      // 上一次运行已经解压好了：留着给安装器认领，不重复占磁盘
      this.attempted.set(version, 'already staged');
      this.log(`stage for ${version} is already ready`);
      return;
    }

    this.stopChild('superseded');
    this.clearTimer();
    this.target = null;
    await this.removeStage(`superseded by ${version}`, stage);
    this.target = { version, installer };
    if (this.idle) this.arm();
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run();
    }, this.idleDelayMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private run(): void {
    const target = this.target;
    if (!target || this.child || this.refused) return;
    if (!this.idle) return;
    let child: PreextractChild;
    try {
      child = this.deps.spawn(target.installer, [...PREEXTRACT_FLAGS], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch (error) {
      this.attempted.set(target.version, 'spawn failed');
      this.log(
        `could not start background pre-extraction of ${target.version}: ${messageOf(error)}`
      );
      return;
    }
    this.child = child;
    this.log(`background pre-extraction of ${target.version} started`);
    child.once('error', (error) => this.finishError(child, error));
    child.once('exit', (code) => this.finishExit(child, code));
  }

  private finishExit(child: PreextractChild, code: number | null): void {
    if (this.child !== child) return;
    this.child = null;
    const version = this.target?.version;
    if (!version) return;
    this.target = null;
    this.attempted.set(version, `exit ${code}`);
    if (code === 0) {
      this.log(`background pre-extraction of ${version} exit 0: ready for the installer`);
      return;
    }
    this.log(
      `background pre-extraction of ${version} exit ${code}: falling back to in-install extraction`
    );
    if (code === 3) {
      // per-machine 安装：安装器拒绝，永久放弃
      this.refused = true;
      this.log('installer refused background pre-extraction (per-machine install): disabled');
    }
  }

  private finishError(child: PreextractChild, error: Error): void {
    if (this.child !== child) return;
    this.child = null;
    const version = this.target?.version;
    if (!version) return;
    this.target = null;
    this.attempted.set(version, 'error');
    this.log(`background pre-extraction of ${version} failed: ${messageOf(error)}`);
  }

  private stopChild(reason: string): void {
    const child = this.child;
    if (!child) return;
    this.child = null;
    try {
      child.kill();
    } catch (error) {
      this.log(`could not stop background pre-extraction: ${messageOf(error)}`);
    }
    this.log(`stopped background pre-extraction (${reason})`);
  }

  private async readStage(): Promise<StageRecord | 'invalid' | null> {
    let raw: string;
    try {
      raw = await this.deps.fs.readFile(this.stageFile());
    } catch (error) {
      if (isMissingFile(error)) return null;
      this.log(`could not read ${PREEXTRACT_STAGE_FILE}: ${messageOf(error)}`);
      return null;
    }
    const record = parseStageRecord(raw);
    return record ?? 'invalid';
  }

  private async removeStage(reason: string, known?: StageRecord | 'invalid' | null): Promise<void> {
    const stage = known === undefined ? await this.readStage() : known;
    if (stage === null) return;
    if (stage !== 'invalid' && isOwnedStageDir(stage.dir, this.deps.execPath)) {
      try {
        await this.deps.fs.removeTree(stage.dir);
        this.log(`removed staged directory (${reason}): ${stage.dir}`);
      } catch (error) {
        this.log(`could not remove staged directory (${reason}): ${messageOf(error)}`);
      }
    } else if (stage !== 'invalid') {
      this.log(`left a foreign staged directory alone (${reason}): ${stage.dir}`);
    }
    await this.removeRecord(reason);
  }

  private async removeRecord(reason: string): Promise<void> {
    try {
      await this.deps.fs.removeFile(this.stageFile());
      this.log(`removed ${PREEXTRACT_STAGE_FILE} (${reason})`);
    } catch (error) {
      if (isMissingFile(error)) return;
      this.log(`could not remove ${PREEXTRACT_STAGE_FILE} (${reason}): ${messageOf(error)}`);
    }
  }

  private stageFile(): string {
    const local = this.deps.localAppData ?? '';
    return win32.join(win32.join(local, PREEXTRACT_STAGE_DIR), PREEXTRACT_STAGE_FILE);
  }

  private enabled(): boolean {
    return this.deps.platform === 'win32' && this.skipReason() === null;
  }

  private skipReason(): string | null {
    if (this.deps.platform !== 'win32') return 'not Windows';
    const local = this.deps.localAppData;
    if (!local) return 'LOCALAPPDATA is missing';
    const installDir = win32.dirname(this.deps.execPath).toLowerCase();
    const root = local.toLowerCase();
    if (installDir !== root && !installDir.startsWith(`${root}\\`)) {
      return 'install is per-machine (all users) or outside %LOCALAPPDATA%';
    }
    return null;
  }

  private log(message: string): void {
    (this.deps.log ?? (() => {}))(`[updater] pre-extract: ${message}`);
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => {});
    return run;
  }

  /** 预解压的任何失败都只记日志：调用方（更新链路）不该看到 rejection */
  private quiet(work: () => Promise<void>): Promise<void> {
    return this.serialize(work).catch((error: unknown) => {
      this.log(`unexpected failure: ${messageOf(error)}`);
    });
  }
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const updatePreextract = new UpdatePreextract({
  platform: process.platform,
  appVersion: () => app.getVersion(),
  execPath: process.execPath,
  localAppData: process.env.LOCALAPPDATA,
  spawn: (command, args, options) => spawn(command, args, options),
  fs: {
    readFile: (file) => readFile(file, 'utf8'),
    removeTree: (dir) => rm(dir, { recursive: true, force: true }),
    removeFile: (file) => rm(file, { force: true }),
  },
  host: {
    onBeforeQuit: (listener) => app.on('before-quit', listener),
    quit: () => app.quit(),
  },
  log: (message) => console.warn(message),
});
