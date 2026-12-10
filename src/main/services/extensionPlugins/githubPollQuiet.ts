import { createHash } from 'node:crypto';

/** 插件已经连续失败 3 次、退避到 30 分钟后才提示。6 小时大约再失败 12 次 */
export const GITHUB_POLL_SUSTAINED_MS = 6 * 60 * 60 * 1000;
export const GITHUB_POLL_PLUGIN_ID = 'enso.github';

const TRANSIENT_ERRORS = new Set([
  'fetch failed',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'socket hang up',
]);

const ITEM_LINE = /^- (\S+) 轮询连续失败 \d+ 次：(.+)（恢复后自动继续）$/u;
const WRAPPER = /^<untrusted-content\b[^<>]*>\n?([\s\S]*)<\/untrusted-content>$/u;
const SUMMARY_PREFIX = 'GitHub 轮询持续失败：';

export interface GithubPollTimer {
  unref(): void;
}

/** now 是醒着的单调时间。阈值用 setTimeout，不跟墙钟比，睡眠和回拨都不算 */
export interface GithubPollClock {
  now(): number;
  wallNow(): number;
  setTimeout(fn: () => void, ms: number): GithubPollTimer;
  clearTimeout(timer: GithubPollTimer): void;
}

export interface GithubPollAudit {
  sessionId: string;
  pluginId: string;
  reason: string;
  head: string;
  hash: string;
}

export interface GithubPollDecision {
  text: string;
  triggerTurn: false;
  deliverAs: 'followUp';
}

export interface GithubPollQuietAlert {
  repos: string[];
  error: string;
  head: string;
}

export function defaultGithubPollClock(): GithubPollClock {
  const handles = new Map<GithubPollTimer, ReturnType<typeof setTimeout>>();
  return {
    now: () => performance.now(),
    wallNow: () => Date.now(),
    setTimeout(fn, ms) {
      const handle: GithubPollTimer = {
        unref() {
          handles.get(handle)?.unref();
        },
      };
      const timer = setTimeout(() => {
        handles.delete(handle);
        fn();
      }, ms);
      timer.unref();
      handles.set(handle, timer);
      return handle;
    },
    clearTimeout(timer) {
      const handle = handles.get(timer);
      if (!handle) return;
      clearTimeout(handle);
      handles.delete(timer);
    },
  };
}

export function isTransientPollError(error: string): boolean {
  const text = error.trim();
  if (TRANSIENT_ERRORS.has(text)) return true;
  return /^UND_ERR_[A-Z0-9_]*TIMEOUT$/u.test(text);
}

/** 与投递审计同一格式：原因、sha256 前 12 位、条目第一行最多 120 字 */
export function githubPollAuditDetail(reason: string, head: string, hash: string): string {
  const text = head
    .replace(/[\r\n\t]+/gu, ' ')
    .trim()
    .slice(0, 120);
  return `${reason} ${hash.slice(0, 12)} ${text}`;
}

/** 剥掉包住整段正文的不可信标签。剥不干净或里面还有别的内容时，分类会失败并原样投递 */
export function stripUntrustedWrappers(text: string): string {
  let current = text.trim();
  for (let depth = 0; depth < 4; depth += 1) {
    const match = WRAPPER.exec(current);
    if (!match?.[1]) break;
    current = match[1].trim();
  }
  return current;
}

/**
 * 整段都是瞬时网络失败才静音。有一条不像、条数对不上、或不是 enso.github，返回 null（原样投递）。
 */
export function classifyGithubPollAlert(
  pluginId: string,
  text: string
): GithubPollQuietAlert | null {
  if (pluginId !== GITHUB_POLL_PLUGIN_ID) return null;
  const lines = stripUntrustedWrappers(text).split('\n');
  const items = lines.filter((line) => line.trimStart().startsWith('- '));
  if (items.length === 0) return null;
  const parsed: { repo: string; error: string; line: string }[] = [];
  for (const line of items) {
    const match = ITEM_LINE.exec(line.trim());
    if (!match?.[1] || !match[2]) return null;
    const error = match[2].trim();
    if (!isTransientPollError(error)) return null;
    parsed.push({ repo: match[1], error, line: line.trim() });
  }
  const header = lines.find((line) => line.startsWith('GitHub 动态'));
  const count = header?.match(/共\s*(\d+)\s*条/u);
  if (count?.[1] !== undefined && Number(count[1]) !== items.length) return null;
  return {
    repos: [...new Set(parsed.map((item) => item.repo))],
    error: parsed[parsed.length - 1]?.error ?? '',
    head: parsed[0]?.line ?? '',
  };
}

interface Outage {
  sinceWall: number;
  count: number;
  repos: Set<string>;
  lastError: string;
  summarized: boolean;
  timer: GithubPollTimer | null;
}

function summaryOf(outage: Outage): string {
  const date = new Date(outage.sinceWall);
  const pad = (value: number) => String(value).padStart(2, '0');
  const repos = [...outage.repos].join('、');
  return (
    `${SUMMARY_PREFIX}首次提示 ${pad(date.getHours())}:${pad(date.getMinutes())} 起 6 小时内没有恢复迹象，` +
    `期间 ${outage.count} 次失败提示（${repos}），最近错误：${outage.lastError}；可用 github_watch_status 查看`
  );
}

export function createGithubPollQuiet(ports: {
  clock: GithubPollClock;
  deliverSummary(sessionId: string, pluginId: string, text: string): void;
  audit(entry: GithubPollAudit): void;
}): {
  apply(input: {
    pluginId: string;
    sessionId: string;
    text: string;
    /** 插件自报的消息种类；alert 表示插件自己负责失败审计与汇总 */
    kind?: 'alert' | undefined;
  }): GithubPollDecision | null;
  dispose(): void;
} {
  const outages = new Map<string, Outage>();
  const keyOf = (sessionId: string, pluginId: string) => `${sessionId}\0${pluginId}`;

  function reset(sessionId: string, pluginId: string): void {
    const outage = outages.get(keyOf(sessionId, pluginId));
    if (!outage) return;
    if (outage.timer) ports.clock.clearTimeout(outage.timer);
    outages.delete(keyOf(sessionId, pluginId));
  }

  function apply(input: {
    pluginId: string;
    sessionId: string;
    text: string;
    kind?: 'alert' | undefined;
  }): GithubPollDecision | null {
    if (input.pluginId !== GITHUB_POLL_PLUGIN_ID) return null;
    if (input.kind === 'alert') {
      // 插件自报提醒类事件后，审计与持续失败汇总都归插件管：清掉宿主为旧文案攒的状态，
      // 否则已经恢复的会话仍会在 6 小时后收到一条「没有恢复迹象」的误报。
      reset(input.sessionId, input.pluginId);
      return null;
    }
    if (stripUntrustedWrappers(input.text).startsWith(SUMMARY_PREFIX)) return null;
    const alert = classifyGithubPollAlert(input.pluginId, input.text);
    if (!alert) {
      reset(input.sessionId, input.pluginId);
      return null;
    }
    const id = keyOf(input.sessionId, input.pluginId);
    let outage = outages.get(id);
    if (!outage) {
      outage = {
        sinceWall: ports.clock.wallNow(),
        count: 0,
        repos: new Set(),
        lastError: alert.error,
        summarized: false,
        timer: null,
      };
      outages.set(id, outage);
      outage.timer = ports.clock.setTimeout(() => {
        const current = outages.get(id);
        if (!current || current.summarized) return;
        current.summarized = true;
        current.timer = null;
        ports.deliverSummary(input.sessionId, input.pluginId, summaryOf(current));
      }, GITHUB_POLL_SUSTAINED_MS);
      outage.timer.unref();
    }
    outage.count += 1;
    for (const repo of alert.repos) outage.repos.add(repo);
    outage.lastError = alert.error;
    ports.audit({
      sessionId: input.sessionId,
      pluginId: input.pluginId,
      reason: 'transient',
      head: alert.head,
      hash: createHash('sha256').update(input.text).digest('hex'),
    });
    return { text: input.text, triggerTurn: false, deliverAs: 'followUp' };
  }

  return {
    apply,
    dispose() {
      for (const outage of outages.values()) {
        if (outage.timer) ports.clock.clearTimeout(outage.timer);
      }
      outages.clear();
    },
  };
}
