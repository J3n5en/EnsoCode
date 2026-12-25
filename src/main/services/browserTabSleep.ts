/**
 * 后台浏览器标签页休眠调度（Main）：
 * - 记录每个离屏标签的最后可见时间（lastVisibleAt）。
 * - 后台活跃 WebContentsView 上限默认 4 个（LRU 淘汰最久未见的标签）。
 * - 隐藏超过默认 10 分钟（TTL）的标签自动休眠，释放其 WebContentsView 渲染进程内存。
 * - 休眠时保留 `{ id, ownerSessionId, url, title, favicon, sleeping: true }` 元数据，
 *   切回或被 agent 定位时透明重建并重载原 URL。
 */

export const DEFAULT_MAX_HIDDEN_VIEWS = 4;
export const DEFAULT_HIDDEN_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_SLEEP_SWEEP_INTERVAL_MS = 30_000;

/** 前进/后退记录；pageState 带滚动位置与表单内容 */
export interface TabHistory {
  entries: Array<{ url: string; title: string; pageState?: string }>;
  index: number;
}

export interface SleepingTabMetadata {
  id: string;
  ownerSessionId: string;
  url: string;
  title: string;
  favicon: string | null;
  sleeping: true;
  sleptAt: number;
  lastVisibleAt: number;
  /** 标签最初打开的时间：列表按它排序，休眠与唤醒不改变序号 */
  createdAt?: number;
  history?: TabHistory;
}

export interface TabSleepCandidate {
  id: string;
  ownerSessionId: string;
  url: string;
  title: string;
  favicon: string | null;
  /** 当前可见 / 激活标签 */
  visible: boolean;
  /** 正在播放音频（webContents.isCurrentlyAudible()） */
  audible: boolean;
  /** 正在播放媒体（静音视频不算发声，也不能中断） */
  playingMedia?: boolean;
  loading?: boolean;
  downloading?: boolean;
  /** 正在画中画 / 实时流镜像预览 */
  mirrored: boolean;
  /** 正被 agent 占用（browserTabClaims / locked / activeOps） */
  claimedByAgent: boolean;
  /** 正在检查（DevTools / Design Mode）或录制中 */
  inspectingOrRecording: boolean;
  /** 本地 file: 预览页（不持久化 URL，销毁后无法恢复） */
  isFilePreview?: boolean;
}

export interface BrowserTabSleepOptions {
  maxHiddenViews?: number;
  hiddenTtlMs?: number;
  now?: () => number;
}

const isRestorableHttpUrl = (url: string): boolean =>
  url.startsWith('http://') || url.startsWith('https://');

/**
 * 严格豁免判断：以下任一条件成立时绝不休眠。
 * - 当前可见/激活
 * - 正在播放声音或视频、正在加载、正在下载
 * - 正被 PiP / 实时预览镜像
 * - 正被 agent 占用或操作中
 * - 正在 DevTools / Design Mode 检查或录制中
 * - 本地 file: 预览或无可恢复的 HTTP(S) URL
 */
export function isTabSleepExempt(candidate: TabSleepCandidate): boolean {
  if (candidate.visible) return true;
  if (candidate.audible || candidate.playingMedia) return true;
  if (candidate.loading || candidate.downloading) return true;
  if (candidate.mirrored) return true;
  if (candidate.claimedByAgent) return true;
  if (candidate.inspectingOrRecording) return true;
  if (candidate.isFilePreview || candidate.url.startsWith('file:')) return true;
  if (!isRestorableHttpUrl(candidate.url)) return true;
  return false;
}

export class BrowserTabSleepManager {
  readonly maxHiddenViews: number;
  readonly hiddenTtlMs: number;
  private readonly now: () => number;
  /** 已进入离屏跟踪的标签 -> 最后可见/活跃时间戳 */
  private readonly lastVisibleAt = new Map<string, number>();
  /** 休眠中的标签元数据（WebContentsView 已释放） */
  private readonly sleepingTabs = new Map<string, SleepingTabMetadata>();

  constructor(options: BrowserTabSleepOptions = {}) {
    this.maxHiddenViews = Math.max(0, options.maxHiddenViews ?? DEFAULT_MAX_HIDDEN_VIEWS);
    this.hiddenTtlMs = Math.max(0, options.hiddenTtlMs ?? DEFAULT_HIDDEN_TTL_MS);
    this.now = options.now ?? (() => Date.now());
  }

  /** 标签变为可见：更新时间戳并移出休眠表 */
  markVisible(tabId: string, at = this.now()): void {
    this.lastVisibleAt.set(tabId, at);
    this.sleepingTabs.delete(tabId);
  }

  /** 标签退到后台：记录离屏起始时间（即最后可见时间） */
  markHidden(tabId: string, at = this.now()): void {
    this.lastVisibleAt.set(tabId, at);
  }

  /** 记录后台活动时间，但不把从未在面板显示过的无头标签纳入休眠跟踪 */
  touchIfTracked(tabId: string, at = this.now()): void {
    if (this.lastVisibleAt.has(tabId)) {
      this.lastVisibleAt.set(tabId, at);
    }
  }

  lastVisibleTime(tabId: string): number | undefined {
    return this.lastVisibleAt.get(tabId);
  }

  hasTrackedHiddenTabs(): boolean {
    return this.lastVisibleAt.size > 0;
  }

  isSleeping(tabId: string): boolean {
    return this.sleepingTabs.has(tabId);
  }

  getSleeping(tabId: string): SleepingTabMetadata | undefined {
    return this.sleepingTabs.get(tabId);
  }

  listSleeping(ownerSessionId?: string): SleepingTabMetadata[] {
    const all = [...this.sleepingTabs.values()];
    return ownerSessionId ? all.filter((tab) => tab.ownerSessionId === ownerSessionId) : all;
  }

  /** 记录已休眠标签元数据 */
  recordSleeping(
    input: {
      id: string;
      ownerSessionId: string;
      url: string;
      title: string;
      favicon: string | null;
      createdAt?: number;
      history?: TabHistory;
    },
    at = this.now()
  ): SleepingTabMetadata {
    const lastVisible = this.lastVisibleAt.get(input.id) ?? at;
    const meta: SleepingTabMetadata = {
      id: input.id,
      ownerSessionId: input.ownerSessionId,
      url: input.url,
      title: input.title,
      favicon: input.favicon,
      sleeping: true,
      sleptAt: at,
      lastVisibleAt: lastVisible,
      ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
      ...(input.history ? { history: input.history } : {}),
    };
    this.lastVisibleAt.delete(input.id);
    this.sleepingTabs.set(input.id, meta);
    return meta;
  }

  /** 唤醒时取出并移除休眠元数据 */
  takeSleeping(tabId: string, at = this.now()): SleepingTabMetadata | undefined {
    const meta = this.sleepingTabs.get(tabId);
    if (!meta) return undefined;
    this.sleepingTabs.delete(tabId);
    this.lastVisibleAt.set(tabId, at);
    return meta;
  }

  /** 标签被关闭时彻底遗忘 */
  forget(tabId: string): void {
    this.lastVisibleAt.delete(tabId);
    this.sleepingTabs.delete(tabId);
  }

  /** 清空指定会话下的所有休眠记录 */
  forgetSession(ownerSessionId: string): string[] {
    const removed: string[] = [];
    for (const [id, meta] of this.sleepingTabs) {
      if (meta.ownerSessionId === ownerSessionId) {
        this.sleepingTabs.delete(id);
        this.lastVisibleAt.delete(id);
        removed.push(id);
      }
    }
    return removed;
  }

  /**
   * 选出当前应当休眠的后台标签：
   * 1. 只考虑已纳入离屏跟踪且未豁免的候选标签。
   * 2. 隐藏时长 >= hiddenTtlMs 的全部休眠（TTL 策略）。
   * 3. 剩余未过期标签按 lastVisibleAt 从新到旧排序，超出 maxHiddenViews 的最久未见标签全部休眠（LRU 策略）。
   */
  selectTabsToSleep(
    candidates: readonly TabSleepCandidate[],
    at = this.now()
  ): TabSleepCandidate[] {
    const eligible: Array<{ candidate: TabSleepCandidate; lastVisibleAt: number }> = [];
    for (const candidate of candidates) {
      if (isTabSleepExempt(candidate)) continue;
      const seen = this.lastVisibleAt.get(candidate.id);
      if (seen === undefined) continue;
      eligible.push({ candidate, lastVisibleAt: seen });
    }

    const toSleep: TabSleepCandidate[] = [];
    const remaining: Array<{ candidate: TabSleepCandidate; lastVisibleAt: number }> = [];

    for (const entry of eligible) {
      if (at - entry.lastVisibleAt >= this.hiddenTtlMs) {
        toSleep.push(entry.candidate);
      } else {
        remaining.push(entry);
      }
    }

    if (remaining.length > this.maxHiddenViews) {
      // 最新的保留在前 maxHiddenViews 个，更旧的全部进入休眠列表（按最旧优先）
      remaining.sort((a, b) => b.lastVisibleAt - a.lastVisibleAt);
      const evicted = remaining.slice(this.maxHiddenViews).reverse();
      for (const entry of evicted) {
        toSleep.push(entry.candidate);
      }
    }

    return toSleep;
  }
}
