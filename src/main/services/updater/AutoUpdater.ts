import path from 'node:path';
import { is } from '@electron-toolkit/utils';
import { redactSecrets } from '@shared/redactSecrets';
import { IPC_CHANNELS } from '@shared/types/ipc';
import type {
  ManualInstall,
  RestartToUpdateResult,
  UpdateCheckResult,
  UpdateStatus,
} from '@shared/types/updater';
import { applyUpdateChannel, type UpdateChannel } from '@shared/updater/channel';
import { classifyUpdateCheckError } from '@shared/updater/checkError';
import { AUTO_RESTART_IDLE_MS, type AutoRestartMode } from '@shared/updater/idleRestart';
import { normalizeReleaseNotes } from '@shared/updater/releaseNotes';
import { compareReleaseVersions, isNewerRelease } from '@shared/updater/releaseVersion';
import { app, BaseWindow, dialog, autoUpdater as nativeAutoUpdater } from 'electron';
import electronUpdater from 'electron-updater';
import { waitWithExitDialog } from '../../ipc/appRestart';
import { needsQuitCheckpoint } from '../../ipc/sessionIndex';
import { flushSettings, readLocale, writeTrayReenterAfterUpdate } from '../../ipc/settings';
import { onUserInputActivityChange } from '../../ipc/unsentDrafts';
import { sendToAllWindows } from '../../windows/createAppWindow';
import { cancelAgentQuitCheckpoint, prepareAgentWorkerForQuit } from '../agentHost';
import { quitWatchdog } from '../appQuitWatchdog';
import { markExitForUpdate } from '../exitInterruptHost';
import { IdleRestartGate } from './idleRestartGate';
import { currentIdleRestartObservation } from './idleRestartSnapshot';
import {
  canAutoInstall,
  inspectAppSignature,
  isCodeSignatureError,
  manualInstallFor,
} from './localBuildInstall';
import {
  clearUpdateRetry,
  MAX_AUTO_ATTEMPTS,
  readUpdateRetry,
  retryDelayMs,
  type UpdateRetryRecord,
  writeUpdateRetry,
} from './retryBackoff';
import { ensureFallbackUpdateConfig, releasesBaseUrl } from './updateFeed';
import { updatePreextract } from './updatePreextract';

const { autoUpdater, CancellationToken } = electronUpdater;

// 周期检查:4 小时
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
// 下载停滞判定：已下载字节数（transferred）这么久没变就取消重来。
// 看的是「有没有进展」而不是速度：慢但一直在动的下载不能被误杀
const DOWNLOAD_STALL_TIMEOUT_MS = 5 * 60 * 1000;
// focus 检查最小间隔:30 分钟
const MIN_FOCUS_CHECK_INTERVAL_MS = 30 * 60 * 1000;
// 安装前复查远端的等待上限：网络卡住不该让「重启更新」一直没反应
const RECHECK_TIMEOUT_MS = 15_000;
// 渠道元数据取不到时补一次短延后重试：最新构建可能刚好在发布，别让用户等满 4 小时
const CHANNEL_FILE_RETRY_MS = 5 * 60 * 1000;
const CHANNEL_FILE_RETRY_LIMIT = 3;
const BUSY_POLL_MS = 5_000;
// 渲染层落盘只等在途的设置写入（毫秒级）；短于通用的 5s，超时由这里记日志
const UPDATE_FLUSH_TIMEOUT_MS = 3_000;
const UPDATE_CHECK_ERROR_MAX = 200;

/**
 * 自动更新单例(移植自 EnsoAI,剥离 proxy 耦合)。
 * 事件 → 广播全部窗口;
 * 周期 + focus 去抖检查;下载完成后停后续检查并提示重启。
 */
class AutoUpdaterService {
  private mainWindow: BaseWindow | null = null;
  private updateDownloaded = false;
  private checkIntervalId: NodeJS.Timeout | null = null;
  private initialCheckTimer: NodeJS.Timeout | null = null;
  private channelFileRetryTimer: NodeJS.Timeout | null = null;
  private channelFileRetries = 0;
  private lastCheckTime = 0;
  private onFocusHandler: (() => void) | null = null;
  private quittingForUpdate = false;
  private autoRestartMode: AutoRestartMode = 'off';
  private idleGate = new IdleRestartGate();
  private idleTimer: NodeJS.Timeout | null = null;
  private installingIdleRestart = false;
  private downloadedInfo: UpdateStatus['info'];
  private autoUpdateEnabled = true;
  /** 无 app-update.yml 的本地构建（electron-builder --dir） */
  private localBuild = false;
  /** 本地构建签名装不上正式包：只检查，不下载 */
  private manualInstallOnly = false;
  private localBuildReady: Promise<void> | null = null;
  private availableInfo: electronUpdater.UpdateInfo | undefined;
  /** 已投影的当前可下载版本信息：download-progress 频繁触发，避免每次重复清洗 releaseNotes */
  private availableProjectedInfo: UpdateStatus['info'];
  private lastStatus: UpdateStatus | null = null;
  private offUserInput: (() => void) | null = null;
  /** 已下载的旧包被远端更高版本替代：这一轮下载要说明是「重新下载」，以及在下哪个版本 */
  private superseded: { from: string; to: string } | undefined;
  private revalidatePromise: Promise<boolean> | null = null;
  /**
   * 已经下好、正把 zip 交给原生安装器（macOS 上是 Squirrel.Mac，经 electron-updater 起的本地代理）的下载次数。
   * 交接在途时再问远端，electron-updater 会照 autoDownload 把同一个包再下一次、关旧代理起新代理、
   * 再把同一份 zip 交给 Squirrel.Mac，前一次还在跑的 ditto 被清掉就报 ENOENT 的假失败。
   */
  private handoffsInFlight = 0;
  /** 下载停滞看门狗：transferred 一段时间没变就取消这次下载 */
  private stallTimer: NodeJS.Timeout | null = null;
  private downloadTransferred = -1;
  /** 字节已下完、正交给原生安装器：之后的报错不属于下载失败 */
  private downloadBytesComplete = false;
  /** 当前这次下载的取消句柄（手动下载自己建的，或自动下载时 electron-updater 给的） */
  private cancelToken: electronUpdater.CancellationToken | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  /** 同一目标版本的连续下载失败记账（落盘，跨重启生效） */
  private retry: UpdateRetryRecord | null = null;
  /** 退避截止时刻（performance.now 单调时钟）：运行中墙钟回拨不影响等待时长 */
  private retryDueAt = 0;
  /** 安装前复查发出的那次检查还没落地（超时后照装时它可能还在跑） */
  private revalidateCheckPending = false;
  /** Windows 后台预解压：空闲触发与 stage 清理（其他平台与 per-machine 安装下全是 no-op） */
  private readonly preextract = updatePreextract;

  init(
    window: BaseWindow,
    autoUpdateEnabled = true,
    autoRestartMode: AutoRestartMode = 'off',
    channel: UpdateChannel = 'stable'
  ): void {
    this.mainWindow = window;
    this.autoRestartMode = autoRestartMode;
    applyUpdateChannel(autoUpdater, channel);
    this.loadPersistedRetry();
    // 上次运行留下的后台预解压记录：已经装上或比当前版本旧就清掉（只删记录指名的精确路径）
    void this.preextract.cleanupOnStartup();
    // 正常退出（autoInstallOnAppQuit）时预解压可能还在跑：先等一小会儿再放行退出
    this.preextract.attachQuitHold();

    if (is.dev) {
      autoUpdater.logger = console;
    }
    this.setupLocalBuild();

    autoUpdater.on('checking-for-update', () => {
      // 到上限后的自动检查只问版本：别用「检查中」盖掉已暂停的说明和「重试」按钮
      if (this.isRetryExhausted()) return;
      this.sendStatus({ status: 'checking' });
    });
    autoUpdater.on('update-available', (info) => {
      this.availableInfo = info;
      this.availableProjectedInfo = projectInfo(info);
      // 远端换了版本：之前那个版本的失败次数和退避不再算数
      if (this.retry && this.retry.version !== info.version) this.resetRetry();
      // 自动下载紧接着就会把包交给原生安装器：从这里到 update-downloaded / error 之间不再问远端
      if (autoUpdater.autoDownload) this.beginHandoff();
      // 这一版已经连续失败到上限：别用「发现新版本」盖掉失败说明和「重试」按钮。
      // 重启后第一次复查把已暂停亮出来；已经在显示就不重发，每发一次横幅都会重新展开
      if (this.retry?.version === info.version && this.isRetryExhausted()) {
        if (!this.lastStatus?.downloadRetryExhausted) {
          this.sendStatus({
            status: 'error',
            error: 'Automatic download retries paused after repeated failures',
            downloadRetryExhausted: true,
          });
        }
        return;
      }
      this.sendStatus({
        status: 'available',
        info: this.availableProjectedInfo,
        ...(this.manualInstallOnly ? { manualInstall: manualInstallFor(info, process.arch) } : {}),
      });
    });
    autoUpdater.on('update-not-available', (info) => {
      this.availableProjectedInfo = undefined;
      // 下载失败的那一版远端已经不再提供
      if (this.retry && this.retry.version !== info.version) this.resetRetry();
      this.sendStatus({ status: 'not-available', info: projectInfo(info) });
    });
    autoUpdater.on('download-progress', (progress) => {
      this.noteDownloadProgress(progress.transferred, progress.total);
      const info = this.downloadInfo();
      this.sendStatus({
        status: 'downloading',
        progress: {
          percent: progress.percent,
          bytesPerSecond: progress.bytesPerSecond,
          total: progress.total,
          transferred: progress.transferred,
        },
        ...(info ? { info } : {}),
        ...(this.superseded ? { supersededFrom: this.superseded.from } : {}),
      });
    });
    autoUpdater.on('update-downloaded', (info) => {
      this.settleHandoff();
      this.clearStallWatchdog();
      this.cancelToken = null;
      this.resetRetry();
      // 复查时 electron-updater 会把手里这个包按 sha512 再校验一遍，然后照样发一次 update-downloaded：
      // 同一个版本不要重置空闲计时，也不要把用户关掉的横幅又弹回来
      if (this.updateDownloaded && this.downloadedInfo?.version === info.version) return;
      this.updateDownloaded = true;
      this.idleGate.reset();
      // 新包已经下好：这一轮不再算「重新下载」
      this.superseded = undefined;
      // 上一个包被安装器拒绝时关掉了退出安装；新下载的包恢复按设置
      this.applyAutoDownload();
      // 下载完成后不再自动问远端（内测渠道一出新版就会把手里的包换掉、反复提示）；
      // 用户点「重启更新」时 install() 仍会先复查一次，不会装上过期的包
      this.downloadedInfo = projectInfo(info);
      this.sendStatus({ status: 'downloaded', info: this.downloadedInfo });
      // 新包下载完成：等应用空闲再静默预解压（换版本时先清掉旧 stage）
      void this.preextract.noteDownload(info.version, info.downloadedFile);
      this.notifyIdleStateChanged();
    });
    autoUpdater.on('error', (error, message?: string) => {
      // 安装前复查那次检查失败（electron-updater 先发 error 再拒绝，检查失败带 message）：
      // 复查自己按「问不通就照装」处理，不是下载或安装失败，别撤包、别打断已开始的安装
      if (this.revalidateCheckPending && message !== undefined) {
        console.warn(`[updater] 安装前复查的检查失败，忽略: ${error.message}`);
        return;
      }
      // Squirrel 解档报错时，若还有别的下载在途，这个错只能来自更早那次交接：
      // 后一次接手会清掉前一次还在跑的 ditto，前一次报的 ENOENT 是陈旧错误，
      // 只记日志；真失败（没有别的交接接手）照下面正常报错
      const superseded = this.handoffsInFlight > 0 && isSquirrelArchiverError(error);
      this.settleHandoff();
      if (superseded) {
        console.warn(`[updater] 已被后续交接取代的 Squirrel 解档错误，忽略: ${error.message}`);
        return;
      }
      this.clearStallWatchdog();
      this.cancelToken = null;
      // 出错时不再继续占用磁盘：停掉预解压，需要时由随后的 drop 清掉 stage
      this.preextract.cancel('updater error');
      const installing = this.quittingForUpdate;
      const errorKind = classifyUpdateCheckError(error);
      const manualInstall =
        this.localBuild && isCodeSignatureError(error.message)
          ? this.fallBackToManualInstall()
          : undefined;
      const targetVersion = this.superseded?.to ?? this.availableInfo?.version;
      const wasDownloaded = this.updateDownloaded;
      const installerStage = installing || wasDownloaded || this.downloadBytesComplete;
      // 重新下载新版本失败：这一轮不再是「重新下载」，状态交给下面的错误提示
      this.superseded = undefined;
      // 下载完成之后检查已停，错误只会来自原生安装器（如 Squirrel 校验签名失败）：
      // 已下载的包装不上，撤掉待重启状态，否则错误被 downloaded 吞掉、「重启更新」点了没反应
      if (this.updateDownloaded && !installing) this.dropDownloadedUpdate();
      // 检查/下载失败记一次账并退避；安装器拒装、渠道元数据缺失各有自己的处理
      if (!installerStage && errorKind !== 'channel-metadata-missing') {
        this.recordAttemptFailure(targetVersion);
      }
      this.sendStatus({
        status: 'error',
        error: error.message,
        ...(errorKind ? { errorKind } : {}),
        ...(manualInstall ? { manualInstall } : {}),
        ...(!installerStage && this.isRetryExhausted() ? { downloadRetryExhausted: true } : {}),
      });
      if (errorKind === 'channel-metadata-missing') this.scheduleChannelFileRetry();
      if (installing) this.recoverFailedInstall(error.message);
    });
    // Squirrel 接手后先关全部窗口、再发 before-quit：安全点已过，收尾期限收紧
    nativeAutoUpdater.on('before-quit-for-update', () =>
      quitWatchdog.step('安装更新：关闭所有窗口', { finishing: true })
    );

    autoUpdater.autoDownload = autoUpdateEnabled;

    // focus 触发检查(30 分钟去抖)
    this.onFocusHandler = () => {
      if (
        this.autoUpdateEnabled &&
        Date.now() - this.lastCheckTime >= MIN_FOCUS_CHECK_INTERVAL_MS
      ) {
        this.runScheduledCheck();
      }
    };
    window.on('focus', this.onFocusHandler);
    window.on('focus', () => this.notifyIdleStateChanged());
    window.on('blur', () => this.notifyIdleStateChanged());
    window.once('closed', () => {
      if (this.mainWindow === window) {
        this.mainWindow = null;
        this.onFocusHandler = null;
      }
    });

    this.setAutoUpdateEnabled(autoUpdateEnabled);
    app.on('browser-window-focus', () => this.notifyIdleStateChanged());
    app.on('browser-window-blur', () => this.notifyIdleStateChanged());
    this.offUserInput?.();
    this.offUserInput = onUserInputActivityChange(() => this.notifyIdleStateChanged());
  }

  /** --dir 构建缺 app-update.yml：改用内置 feed；macOS 上再看签名能否通过 Squirrel.Mac 校验 */
  private setupLocalBuild(): void {
    if (!process.resourcesPath) return;
    let configPath: string | null;
    try {
      configPath = ensureFallbackUpdateConfig(
        process.resourcesPath,
        path.join(app.getPath('userData'), 'updater')
      );
    } catch (error) {
      console.error('Failed to write fallback update config:', error);
      return;
    }
    if (!configPath) return;
    this.localBuild = true;
    autoUpdater.updateConfigPath = configPath;
    if (process.platform !== 'darwin') return;
    this.localBuildReady = inspectAppSignature(
      path.resolve(process.resourcesPath, '..', '..')
    ).then((kind) => {
      if (canAutoInstall(kind)) return;
      console.warn(`[updater] local build signature=${kind}: updates require manual install`);
      this.manualInstallOnly = true;
      this.applyAutoDownload();
    });
  }

  /** Squirrel.Mac 拒装本地构建：撤掉已下载/待重启状态，之后只给手动下载入口 */
  private fallBackToManualInstall(): ManualInstall {
    this.manualInstallOnly = true;
    this.applyAutoDownload();
    this.updateDownloaded = false;
    this.downloadedInfo = undefined;
    this.idleGate.reset();
    this.clearIdleTimer();
    if (this.quittingForUpdate) {
      this.quittingForUpdate = false;
      cancelAgentQuitCheckpoint();
    }
    if (this.autoUpdateEnabled && !this.checkIntervalId) {
      this.startCheckTimer(CHECK_INTERVAL_MS);
    }
    return manualInstallFor(this.availableInfo, process.arch);
  }

  /** 安装更新途中出错（窗口可能已被 quitAndInstall 关掉）：撤掉退出流程，恢复主窗口并说明原因 */
  private recoverFailedInstall(message: string): void {
    if (this.quittingForUpdate) {
      this.quittingForUpdate = false;
      cancelAgentQuitCheckpoint();
    }
    quitWatchdog.cancel();
    this.idleGate.markFailed();
    this.clearIdleTimer();
    writeTrayReenterAfterUpdate(false);
    void import('../appServerMode')
      .then(({ leaveServerMode }) => {
        leaveServerMode();
        const text = readLocale() === 'zh' ? `重启失败：${message}` : `Restart failed: ${message}`;
        const win = BaseWindow.getFocusedWindow();
        return win && !win.isDestroyed()
          ? dialog.showMessageBox(win, { type: 'error', message: text })
          : dialog.showMessageBox({ type: 'error', message: text });
      })
      .catch((error: unknown) => console.error('[updater] 恢复窗口失败:', error));
  }

  /** 已下载的更新被原生安装器拒绝：不再提示重启，也不在退出时拿它重试安装 */
  private dropDownloadedUpdate(): void {
    this.updateDownloaded = false;
    this.downloadedInfo = undefined;
    autoUpdater.autoInstallOnAppQuit = false;
    this.idleGate.markFailed();
    this.clearIdleTimer();
    this.preextract.cancel('update dropped');
    void this.preextract.cleanupStage('update dropped');
    // 撤掉已下载状态后要接上常规检查，否则只剩手动检查和窗口聚焦能找到修好的新版
    if (this.autoUpdateEnabled && !this.checkIntervalId) {
      this.startCheckTimer(CHECK_INTERVAL_MS);
    }
  }

  private applyAutoDownload(): void {
    const auto = this.autoUpdateEnabled && !this.manualInstallOnly;
    autoUpdater.autoDownload = auto;
    autoUpdater.autoInstallOnAppQuit = auto;
  }

  /** 下载开始（electron-updater 按 autoDownload 起的，或用户点下载）：之后它会把包交给原生安装器 */
  private beginHandoff(): void {
    this.handoffsInFlight += 1;
    this.downloadTransferred = -1;
    this.downloadBytesComplete = false;
    // 看门狗在收到第一条下载进度时才起：缓存命中没有 download-progress，不能把交给 Squirrel 解档算成停滞
  }

  /** 这次交接有结果了（原生安装器收下，或下载/交接报错） */
  private settleHandoff(): void {
    if (this.handoffsInFlight > 0) this.handoffsInFlight -= 1;
  }

  /** 进度有变化才续命：慢但在动的下载不会被判停滞 */
  private noteDownloadProgress(transferred: number, total: number): void {
    // 字节已经下完：之后交给原生安装器不再有进度事件，不能当成网络停滞
    if (total > 0 && transferred >= total) {
      this.clearStallWatchdog();
      if (!this.downloadBytesComplete) {
        this.downloadBytesComplete = true;
        // 下载本身已经成功，之前失败攒下的退避记账清零；之后安装器再报错也不算下载失败
        this.resetRetry();
      }
      return;
    }
    if (transferred !== this.downloadTransferred) {
      this.downloadTransferred = transferred;
      this.armStallWatchdog();
    } else if (!this.stallTimer) {
      this.armStallWatchdog();
    }
  }

  private armStallWatchdog(): void {
    this.clearStallWatchdog();
    this.stallTimer = setTimeout(() => this.abortStalledDownload(), DOWNLOAD_STALL_TIMEOUT_MS);
    this.stallTimer.unref?.();
  }

  private clearStallWatchdog(): void {
    if (!this.stallTimer) return;
    clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }

  /**
   * 下载停滞：取消这次下载并按失败处理。
   * electron-updater 对取消（CancellationError）不发 error 事件，失败记账和状态只能在这里做。
   */
  private abortStalledDownload(): void {
    this.stallTimer = null;
    const token = this.cancelToken;
    this.cancelToken = null;
    if (this.handoffsInFlight === 0 && !token) return;
    token?.cancel();
    this.settleHandoff();
    const version = this.superseded?.to ?? this.availableInfo?.version;
    this.superseded = undefined;
    console.warn(
      `[updater] 下载 ${version ?? ''} 超过 ${DOWNLOAD_STALL_TIMEOUT_MS / 60_000} 分钟没有进展，已取消`
    );
    this.recordAttemptFailure(version);
    this.sendStatus({
      status: 'error',
      error: 'Download stalled: no progress for 5 minutes',
      ...(this.isRetryExhausted() ? { downloadRetryExhausted: true } : {}),
    });
  }

  /** 上次运行留下的失败记账：目标版本已经装上（或比不了）就作废 */
  private loadPersistedRetry(): void {
    try {
      const dir = app.getPath('userData');
      const record = readUpdateRetry(dir);
      if (record && compareReleaseVersions(record.version, app.getVersion()) === 1) {
        this.retry = record;
        this.armRetryDue(record.nextAttemptAt - Date.now());
      } else if (record) {
        clearUpdateRetry(dir);
      }
    } catch (error) {
      console.warn('[updater] 读取下载失败记录失败:', error);
    }
  }

  private isRetryExhausted(): boolean {
    return this.retry !== null && this.retry.failures >= MAX_AUTO_ATTEMPTS;
  }

  private recordAttemptFailure(version: string | undefined): void {
    const target = version ?? this.retry?.version;
    if (!target) return;
    const failures = this.retry?.version === target ? this.retry.failures + 1 : 1;
    const delay = Math.min(retryDelayMs(failures), CHECK_INTERVAL_MS);
    this.retry = {
      version: target,
      failures,
      nextAttemptAt: Date.now() + delay,
    };
    this.armRetryDue(delay);
    try {
      writeUpdateRetry(app.getPath('userData'), this.retry);
    } catch (error) {
      console.warn('[updater] 写入下载失败记录失败:', error);
    }
    this.scheduleRetryTimer();
  }

  /** 退避等待最长不超过常规检查间隔（退避上限），用单调时钟计时 */
  private armRetryDue(remainingMs: number): void {
    this.retryDueAt = performance.now() + Math.min(Math.max(remainingMs, 0), CHECK_INTERVAL_MS);
  }

  /** 退避到点后再自动试一次；到上限后 runScheduledCheck 只做版本复查，不会自动重下这一版 */
  private scheduleRetryTimer(): void {
    this.clearRetryTimer();
    if (!this.autoUpdateEnabled || !this.retry) return;
    const delay = this.retryDueAt - performance.now();
    if (delay <= 0) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.runScheduledCheck();
    }, delay);
    this.retryTimer.unref?.();
  }

  private clearRetryTimer(): void {
    if (!this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private resetRetry(): void {
    this.clearRetryTimer();
    this.retry = null;
    this.retryDueAt = 0;
    try {
      clearUpdateRetry(app.getPath('userData'));
    } catch (error) {
      console.warn('[updater] 清除下载失败记录失败:', error);
    }
  }

  /**
   * 手里的包可能已经过时：它躺在硬盘上等重启、或者等退出时静默安装的这段时间里，远端可能已经发了更高的版本。
   * 真装之前、以及它待在硬盘上的时候再问一次远端；远端更高就丢掉旧的、改下最新版。
   * 没有更高版本、版本串比较不了、或者这次问不通都保留现状——复查是为了别让用户装过期的包，
   * 不是给安装加一道网络关卡。
   * @returns 是否因为远端有更高版本而撤掉了手里这个包
   */
  private revalidateDownloadedUpdate(): Promise<boolean> {
    // 安装前复查和手动重启可能同时来：共用同一趟，两个调用拿到同一个结论
    this.revalidatePromise ??= this.doRevalidateDownloadedUpdate().finally(() => {
      this.revalidatePromise = null;
    });
    return this.revalidatePromise;
  }

  private async doRevalidateDownloadedUpdate(): Promise<boolean> {
    const downloaded = this.downloadedInfo?.version;
    // 已经在等安全点准备安装：这时一问远端，electron-updater 就会按 autoDownload 下起新版、清掉手里的安装包
    if (!this.updateDownloaded || !downloaded || this.quittingForUpdate) return false;
    this.lastCheckTime = Date.now();
    // 复查只取远端版本号：autoDownload 开着时 electron-updater 会在这次检查里把同一个包再下一次、
    // 再把同一份 zip 交给 Squirrel.Mac，正在跑的 ditto 就被清掉
    const autoDownload = autoUpdater.autoDownload;
    autoUpdater.autoDownload = false;
    const restoreAutoDownload = () => {
      autoUpdater.autoDownload = autoDownload;
    };
    this.revalidateCheckPending = true;
    let check: ReturnType<typeof autoUpdater.checkForUpdates>;
    try {
      check = autoUpdater.checkForUpdates();
    } catch (error) {
      this.revalidateCheckPending = false;
      throw error;
    }
    void Promise.resolve(check)
      .catch(() => {})
      .finally(() => {
        this.revalidateCheckPending = false;
      });
    let raced: { value: Awaited<ReturnType<typeof autoUpdater.checkForUpdates>> } | null;
    try {
      raced = await withinMs(check, RECHECK_TIMEOUT_MS);
    } catch (error) {
      restoreAutoDownload();
      // 断网或 feed 挂了：手里这个包照装，复查失败不该挡住用户
      console.warn('[updater] 复查远端失败，继续用已下载的包:', error);
      return false;
    }
    if (raced === null) {
      // 这次检查还在跑：等它落地再恢复，否则它随后会在 autoDownload 开着时把同一个包再下一次
      void Promise.resolve(check)
        .catch(() => {})
        .finally(restoreAutoDownload);
      console.warn(
        `[updater] 复查远端超过 ${RECHECK_TIMEOUT_MS}ms 没有结果，继续用已下载的 ${downloaded}`
      );
      return false;
    }
    restoreAutoDownload();
    // 期间安装已经开始、或者包已经被别的路径撤掉：不再动它
    if (!this.updateDownloaded) return false;
    const latestInfo = raced.value?.updateInfo;
    const latest = latestInfo?.version;
    if (!latestInfo || typeof latest !== 'string') return false;
    if (compareReleaseVersions(latest, downloaded) !== 1) return false;
    console.info(`[updater] 已下载 ${downloaded}，远端已到 ${latest}：丢弃旧包，改用最新版`);
    this.discardDownloadedUpdate(downloaded, latestInfo);
    return true;
  }

  /**
   * 手里的包落后于远端：撤掉「已下载」和退出安装，让最新版接到同一个位置。
   * autoDownload 开着时在这里起一次下载（缓存按 sha512 校验，旧文件会自动清掉），
   * 关着时改成「发现新版本」，等用户点下载。
   */
  private discardDownloadedUpdate(from: string, latestInfo: electronUpdater.UpdateInfo): void {
    const latest = latestInfo.version;
    this.updateDownloaded = false;
    this.downloadedInfo = undefined;
    this.availableInfo = latestInfo;
    this.availableProjectedInfo = projectInfo(latestInfo);
    // 退出时的静默安装是同步的，没法在退出前再查一次：先关掉，最新版下好时 update-downloaded 里按设置恢复
    autoUpdater.autoInstallOnAppQuit = false;
    this.idleGate.reset();
    this.clearIdleTimer();
    this.preextract.cancel('update superseded');
    void this.preextract.cleanupStage('update superseded');
    if (!autoUpdater.autoDownload || this.manualInstallOnly) {
      this.superseded = undefined;
      this.sendStatus({ status: 'available', info: this.availableProjectedInfo });
      return;
    }
    this.superseded = { from, to: latest };
    this.sendStatus({
      status: 'downloading',
      info: this.availableProjectedInfo,
      supersededFrom: from,
    });
    // 复查期间关着 autoDownload，这次检查不会自己下新版：恢复设置后自己起一次
    this.startDownload();
  }

  private downloadInfo(): UpdateStatus['info'] {
    if (this.superseded) {
      return this.availableProjectedInfo?.version === this.superseded.to
        ? this.availableProjectedInfo
        : { version: this.superseded.to };
    }
    return this.availableProjectedInfo;
  }

  private startDownload(): void {
    if (this.handoffsInFlight > 0) return;
    this.beginHandoff();
    const countAfterBegin = this.handoffsInFlight;
    const token = new CancellationToken();
    this.cancelToken = token;
    void Promise.resolve(autoUpdater.downloadUpdate(token)).then(
      () => this.finishDownload(token),
      (error: unknown) => {
        this.finishDownload(token);
        // 失败时 electron-updater 自己发 error（闸门在那边放）；没有事件可等的拒绝在这里兜
        this.settleHandoffOnceUnsettled(countAfterBegin);
        // 停滞看门狗取消的：失败已经在那边报过
        if (token.cancelled) return;
        console.error('[updater] 下载最新版失败:', error);
      }
    );
  }

  /** 这次下载的字节阶段结束了（成功、失败或被取消）：撤掉它的看门狗和取消句柄 */
  private finishDownload(token: electronUpdater.CancellationToken): void {
    if (this.cancelToken !== token) return;
    this.cancelToken = null;
    this.clearStallWatchdog();
  }

  /** 只在没有别处放过这次交接时才放：error 事件已经放过的不要重复扣 */
  private settleHandoffOnceUnsettled(countAfterBegin: number): void {
    if (this.handoffsInFlight === countAfterBegin) this.settleHandoff();
  }

  private sendStatus(status: UpdateStatus): void {
    // 下载完成后不再发别的状态,避免更新提示被后续检查冲掉；失败照发，不能吞掉
    if (this.updateDownloaded && status.status !== 'downloaded' && status.status !== 'error') {
      return;
    }
    this.lastStatus = status;
    // 远端界面也要收到：它们能替宿主检查、下载、重启安装
    sendToAllWindows(IPC_CHANNELS.UPDATER_STATUS, status);
  }

  currentStatus(): UpdateStatus | null {
    return this.lastStatus;
  }

  /** manual：用户点的检查/重试，清掉失败次数与退避，按全新的一轮来 */
  async checkForUpdates(options: { manual?: boolean } = {}): Promise<UpdateCheckResult> {
    if (options.manual) this.resetRetry();
    if (this.updateDownloaded) return { ok: true, status: 'downloaded' };
    // 下载/交接在途：这时再问远端，electron-updater 会把同一个包再下一次、二次交接，见 handoffsInFlight
    if (this.handoffsInFlight > 0) return { ok: true, status: 'available' };
    try {
      this.lastCheckTime = Date.now();
      if (this.localBuildReady) await this.localBuildReady;
      const result = await autoUpdater.checkForUpdates();
      this.captureAutoDownload(result);
      const version = result?.updateInfo?.version;
      this.channelFileRetries = 0;
      if (typeof version === 'string' && isNewerRelease(version, app.getVersion())) {
        return { ok: true, status: 'available' };
      }
      return { ok: true, status: 'up-to-date' };
    } catch (error) {
      console.error('Failed to check for updates:', error);
      const errorKind = classifyUpdateCheckError(error);
      return { ok: false, error: publicCheckError(error), ...(errorKind ? { errorKind } : {}) };
    }
  }

  /** 自动下载由 electron-updater 在检查里起：拿住它的取消句柄给看门狗用，拒绝也接住，不成未处理的 rejection */
  private captureAutoDownload(
    result: Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>
  ): void {
    if (!result?.downloadPromise) return;
    const token = result.cancellationToken ?? null;
    this.cancelToken = token;
    void Promise.resolve(result.downloadPromise).then(
      () => {
        if (token) this.finishDownload(token);
      },
      (error: unknown) => {
        if (token) this.finishDownload(token);
        // 失败已由 error 事件处理；被停滞看门狗取消的也已经报过
        if (token?.cancelled) return;
        console.warn('[updater] 自动下载失败:', error);
      }
    );
  }

  /**
   * 渠道元数据暂时取不到（最新构建还在发布、CDN/网络中间层回了 404）：短延后重试几次。
   * 连续失败到上限就不再补，回落到常规周期，避免长期失效时一直打 GitHub。
   */
  private scheduleChannelFileRetry(): void {
    if (!this.autoUpdateEnabled || this.channelFileRetryTimer) return;
    if (this.channelFileRetries >= CHANNEL_FILE_RETRY_LIMIT) return;
    this.channelFileRetries += 1;
    this.channelFileRetryTimer = setTimeout(() => {
      this.channelFileRetryTimer = null;
      this.runScheduledCheck();
    }, CHANNEL_FILE_RETRY_MS);
  }

  private clearChannelFileRetry(): void {
    if (this.channelFileRetryTimer) {
      clearTimeout(this.channelFileRetryTimer);
      this.channelFileRetryTimer = null;
    }
    this.channelFileRetries = 0;
  }

  /**
   * 所有自动检查（周期、窗口聚焦、启动、退避重试、渠道元数据重试）的唯一入口。
   * 已下载就不再问远端（安装前 install() 会复查）；退避没到点不问；
   * 这一版连续失败到上限后只看远端有没有更新的版本，不再自动重下这一版。
   */
  private runScheduledCheck(): void {
    if (!this.autoUpdateEnabled || this.updateDownloaded) return;
    if (this.retry && performance.now() < this.retryDueAt) return;
    if (this.isRetryExhausted()) void this.checkForNewVersionOnly();
    else void this.checkForUpdates();
  }

  /** 只问版本号：远端换了更新的版本才自动下载，失败到上限的那一版不再碰 */
  private async checkForNewVersionOnly(): Promise<void> {
    if (this.handoffsInFlight > 0) return;
    const failedVersion = this.retry?.version;
    const autoDownload = autoUpdater.autoDownload;
    autoUpdater.autoDownload = false;
    try {
      await this.checkForUpdates();
    } finally {
      autoUpdater.autoDownload = autoDownload;
    }
    const found = this.availableInfo?.version;
    if (
      !autoDownload ||
      !this.autoUpdateEnabled ||
      this.updateDownloaded ||
      this.handoffsInFlight > 0 ||
      !found ||
      found === failedVersion
    ) {
      return;
    }
    this.sendStatus({
      status: 'downloading',
      info: this.availableProjectedInfo ?? { version: found },
    });
    this.startDownload();
  }

  private startCheckTimer(intervalMs: number): void {
    if (this.checkIntervalId) clearInterval(this.checkIntervalId);
    this.checkIntervalId = setInterval(() => this.runScheduledCheck(), intervalMs);
  }

  /** 用户点下载/重试：不受自动重试上限限制，失败次数清零 */
  async downloadUpdate(): Promise<void> {
    if (this.manualInstallOnly) return;
    // 已经在下载/交接：electron-updater 会复用同一次下载，别在这里再加一次交接
    if (this.handoffsInFlight > 0) return;
    this.resetRetry();
    this.beginHandoff();
    const countAfterBegin = this.handoffsInFlight;
    const token = new CancellationToken();
    this.cancelToken = token;
    try {
      await autoUpdater.downloadUpdate(token);
      this.finishDownload(token);
    } catch (error) {
      this.finishDownload(token);
      this.settleHandoffOnceUnsettled(countAfterBegin);
      // 停滞看门狗取消的：失败已经报过，再抛只会在渲染层多一条未处理的拒绝
      if (token.cancelled) return;
      console.error('Failed to download update:', error);
      throw error;
    }
  }

  isQuittingForUpdate(): boolean {
    return this.quittingForUpdate;
  }

  /** 用户点重启更新：不等回合结束，直接走优雅重启的安全点 */
  requestRestart(): Promise<RestartToUpdateResult> {
    if (!this.updateDownloaded) return Promise.resolve({ ok: false, reason: 'not-downloaded' });
    return this.install(() => true);
  }

  private async quitAndInstall(): Promise<void> {
    if (!this.updateDownloaded) return;
    this.quittingForUpdate = true;
    quitWatchdog.begin('update', '等 agent 安全点');
    // 退出记录要写明是安装更新：会话里的系统提示据此说清原因
    markExitForUpdate();
    // 与应用退出同一套：先等 agent worker 到安全点、断点与恢复清单落盘，再交给 electron-updater。
    // 没有正在跑的会话立即返回；有命令在跑主窗口弹等待层（等完先关再装），强制退出或等太久（超时）照常安装
    await waitWithExitDialog('update', (onWaitingForTools) =>
      prepareAgentWorkerForQuit({
        reason: 'update',
        hasRunningSessions: needsQuitCheckpoint,
        onWaitingForTools,
        // 装完会重新打开：能脱离的转后台命令交给新实例认回
        keepBackgroundTasks: true,
      })
    );
    try {
      // 预解压还在跑：最多等 3 秒（刚好完成就能直接吃到产物），超时安全终止，不拖住安装
      await this.preextract.settleForQuit();
      quitWatchdog.step('等 Squirrel 接手安装');
      autoUpdater.quitAndInstall();
    } catch (error) {
      // 没退成：worker 已停在安全点，撤掉清单并按断点换代接着跑
      this.quittingForUpdate = false;
      cancelAgentQuitCheckpoint();
      quitWatchdog.cancel();
      throw error;
    }
  }

  setAutoUpdateEnabled(enabled: boolean): void {
    this.autoUpdateEnabled = enabled;
    this.applyAutoDownload();
    if (!enabled) {
      this.clearChannelFileRetry();
      this.clearRetryTimer();
    }
    if (enabled) {
      if (!this.checkIntervalId) {
        this.startCheckTimer(CHECK_INTERVAL_MS);
      }
      // 重启后接上落盘的退避
      this.scheduleRetryTimer();
      if (this.initialCheckTimer) clearTimeout(this.initialCheckTimer);
      this.initialCheckTimer = setTimeout(() => {
        this.initialCheckTimer = null;
        this.runScheduledCheck();
      }, 3000);
    } else {
      if (this.checkIntervalId) {
        clearInterval(this.checkIntervalId);
        this.checkIntervalId = null;
      }
      if (this.initialCheckTimer) {
        clearTimeout(this.initialCheckTimer);
        this.initialCheckTimer = null;
      }
    }
    this.notifyIdleStateChanged();
  }

  /** 切渠道只影响之后的检查；切回稳定版不降级，等下一个正式版 */
  setChannel(channel: UpdateChannel): void {
    applyUpdateChannel(autoUpdater, channel);
    // 换渠道是换一套元数据，重试额度重新给
    this.clearChannelFileRetry();
    this.resetRetry();
    if (this.autoUpdateEnabled) void this.checkForUpdates();
  }

  setAutoRestartMode(mode: AutoRestartMode): void {
    this.autoRestartMode = mode;
    if (mode === 'off') this.idleGate.reset();
    this.notifyIdleStateChanged();
  }

  notifyIdleStateChanged(): void {
    // 预解压只关心「用户在不在使用」：窗口不在前台、近期没有输入才算空闲
    if (this.preextract.pendingVersion() !== null) {
      const { windowFocused, userActive } = currentIdleRestartObservation();
      this.preextract.noteIdleState({ windowFocused, userActive });
    }
    if (this.installingIdleRestart || this.quittingForUpdate || !this.updateDownloaded) {
      this.clearIdleTimer();
      return;
    }
    if (this.idleGate.isFailed() || this.autoRestartMode === 'off' || !autoUpdater.autoDownload) {
      this.clearIdleTimer();
      return;
    }
    const now = Date.now();
    const mode = this.autoRestartMode;
    if (this.idleGate.evaluate(currentIdleRestartObservation(), mode, now)) {
      this.clearIdleTimer();
      // 不等空闲也走同一个优雅重启安全点：在跑的会话按恢复清单续跑
      void this.install(() =>
        this.idleGate.evaluate(currentIdleRestartObservation(), mode, Date.now())
      );
      return;
    }
    const remaining = this.idleGate.delayUntilReadyMs(now);
    this.scheduleIdleCheck(remaining === null ? BUSY_POLL_MS : Math.max(remaining, 250));
  }

  private scheduleIdleCheck(delayMs: number): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(
      () => {
        this.idleTimer = null;
        this.notifyIdleStateChanged();
      },
      Math.min(delayMs, AUTO_RESTART_IDLE_MS)
    );
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** 落盘渲染层状态与设置后安装；recheck 在落盘后复核仍可重启 */
  private async install(recheck: () => boolean): Promise<RestartToUpdateResult> {
    if (this.installingIdleRestart || this.quittingForUpdate) return { ok: false, reason: 'busy' };
    this.installingIdleRestart = true;
    try {
      // 先问远端再落盘与复核：复查可能要等十几秒，落盘、复核到真正退出之间不能再隔一次网络等待
      if (await this.revalidateDownloadedUpdate()) return { ok: false, reason: 'superseded' };
      const { flushRendererPersist, isServerMode } = await import('../appServerMode');
      await flushWithin(flushRendererPersist(), UPDATE_FLUSH_TIMEOUT_MS);
      flushSettings();
      if (!recheck()) return { ok: true };
      if (isServerMode()) writeTrayReenterAfterUpdate(true);
      await this.quitAndInstall();
      return { ok: true };
    } catch (error) {
      console.error('Restart to update failed:', error);
      this.idleGate.markFailed();
      writeTrayReenterAfterUpdate(false);
      this.clearIdleTimer();
      return {
        ok: false,
        reason: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.installingIdleRestart = false;
      if (!this.quittingForUpdate && !this.idleGate.isFailed()) this.notifyIdleStateChanged();
    }
  }
}

/** 渲染层落盘尽力而为：主进程设置随后由 flushSettings 落盘，超时只丢在途的那次写入，记日志后照常安装 */
async function flushWithin(flush: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    flush.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), ms);
    }),
  ]).finally(() => clearTimeout(timer));
  if (timedOut) console.warn(`[updater] 渲染层落盘 ${ms}ms 未回应，跳过等待继续安装`);
}

/** 最多等 ms 毫秒；超时返回 null（和「结果是 null / undefined」区分开），调用方按「这次没有结论」处理 */
async function withinMs<T>(work: Promise<T>, ms: number): Promise<{ value: T } | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    const raced = await Promise.race([Promise.resolve(work).then((value) => ({ value })), timeout]);
    return raced;
  } finally {
    clearTimeout(timer);
  }
}

/** electron-updater 的 UpdateInfo 收窄成可序列化的白名单形状 */
function projectInfo(info: electronUpdater.UpdateInfo): UpdateStatus['info'] {
  const notes = normalizeReleaseNotes(info.releaseNotes);
  return {
    version: info.version,
    ...(notes ? { releaseNotes: notes } : {}),
    ...(info.releaseName ? { releaseName: info.releaseName } : {}),
    releaseUrl: `${releasesBaseUrl}/tag/v${info.version}`,
  };
}

function publicCheckError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const text = redactSecrets(raw, { redactPii: true }).replace(/\s+/g, ' ').trim();
  if (!text) return 'Update check failed';
  return text.length > UPDATE_CHECK_ERROR_MAX
    ? `${text.slice(0, UPDATE_CHECK_ERROR_MAX - 1)}…`
    : text;
}

/** Squirrel.Mac 解档失败（ShipIt 的 ditto 找不到文件）：同一份 zip 被后一次交接接管时会报在陈旧的那次上 */
function isSquirrelArchiverError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const domain = (error as Error & { domain?: unknown }).domain;
  return (
    domain === 'SQRLZipArchiverErrorDomain' || error.message.includes('SQRLZipArchiverErrorDomain')
  );
}

export const autoUpdaterService = new AutoUpdaterService();
