import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Api, AssistantMessageEventStream, Context, Model } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { type MaskReport, MaskReportBuilder } from '@shared/privacyMask/report';
import type { PrivacyMaskSettings } from '@shared/privacyMask/settings';
import { type KnownValue, PrivacyVault } from '@shared/privacyMask/vault';
import { maskDeep, wrapStreamFn } from './index';

export type PrivacyReportSink = (report: MaskReport, model: Model<Api>) => void;

interface PrivacyScope {
  readonly sink: PrivacyReportSink;
  readonly sessionId?: string;
}

const scopes = new AsyncLocalStorage<PrivacyScope>();
export const runWithPrivacyScope = <T>(
  sink: PrivacyReportSink,
  work: () => T,
  sessionId?: string
): T => scopes.run({ sink, sessionId }, work);

const KEY_FILE = 'privacy-mask.key';
const MAX_SESSION_VAULTS = 64;
const inactive = new PrivacyVault({ digest: () => new Uint8Array(32) });
let hmacKey: Buffer | undefined;
let currentSettings: PrivacyMaskSettings | undefined;
let detachedVault: PrivacyVault | undefined;
const sessionVaults = new Map<string, PrivacyVault>();

function loadKey(file: string): Buffer {
  try {
    const key = fs.readFileSync(file);
    if (key.length === 32) return key;
  } catch {
    // 缺失或损坏时重建
  }
  const key = randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, key, { mode: 0o600 });
  } catch {
    // 写不进去也能用：本进程内占位符仍稳定
  }
  return key;
}

function createVault(key: Buffer, onKnown?: (known: KnownValue) => void): PrivacyVault {
  return new PrivacyVault({
    digest: (data) => new Uint8Array(createHmac('sha256', key).update(data).digest()),
    onKnown,
  });
}

/** 子代理、coworker 的会话键是 `${根会话}::…`：整棵会话树共用根会话的 vault */
const vaultKeyOf = (sessionId: string) => sessionId.split('::')[0];

/** 从未开启过就不建 key 文件；开过之后保留值表，关掉只停用规则 */
export function configurePrivacyMasking(agentDir: string, settings: PrivacyMaskSettings): void {
  if (!hmacKey) {
    if (!settings.enabled) return;
    hmacKey = loadKey(path.join(agentDir, KEY_FILE));
    detachedVault = createVault(hmacKey);
  }
  currentSettings = settings;
  detachedVault?.configure(settings);
  for (const v of sessionVaults.values()) v.configure(settings);
}

export function currentPrivacyVault(sessionId?: string): PrivacyVault {
  const scoped = sessionId || scopes.getStore()?.sessionId;
  const sid = scoped ? vaultKeyOf(scoped) : undefined;
  if (sid) {
    const existing = sessionVaults.get(sid);
    if (existing) {
      sessionVaults.delete(sid);
      sessionVaults.set(sid, existing);
      return existing;
    }
    if (hmacKey && currentSettings?.enabled) {
      // 压缩、goal 核验、btw 等旁路请求不归属会话，走 detachedVault：让它也认得各会话学到的值
      const created = createVault(hmacKey, (known) => detachedVault?.adoptKnown(known));
      created.configure(currentSettings);
      sessionVaults.set(sid, created);
      while (sessionVaults.size > MAX_SESSION_VAULTS) {
        const oldest = sessionVaults.keys().next().value;
        if (oldest === undefined) break;
        sessionVaults.delete(oldest);
      }
      return created;
    }
  }
  return detachedVault ?? inactive;
}

export function releasePrivacyVault(sessionId: string): void {
  // 子会话借用根会话的 vault，随根会话一起释放
  if (!sessionId || sessionId !== vaultKeyOf(sessionId)) return;
  sessionVaults.delete(sessionId);
}

type StreamMethod = (
  model: Model<Api>,
  context: Context,
  options?: unknown
) => AssistantMessageEventStream;
type ClassifyMethod = (model: Model<Api>, context: unknown, options?: unknown) => Promise<unknown>;

/**
 * 包共享 runtime 实例的出口：会话、compaction、cache warmer、辅助补全都走这里。
 * complete / completeSimple / 虚拟模型路由内部都回调 this.stream(Simple)，实例属性覆盖即可全覆盖。
 */
export function installPrivacyMasking(runtime: ModelRuntime, fallback: PrivacyReportSink): void {
  const target = runtime as unknown as {
    stream?: StreamMethod;
    streamSimple?: StreamMethod;
    classify?: ClassifyMethod;
  };
  for (const name of ['stream', 'streamSimple'] as const) {
    const method = target[name];
    if (typeof method !== 'function') continue;
    const original: StreamMethod = method.bind(runtime);
    target[name] = (model, context, options) => {
      const scope = scopes.getStore();
      // cache warmer（maxTokens:1）照样脱敏以命中缓存，但不重复记账
      const warm = (options as { maxTokens?: number } | undefined)?.maxTokens === 1;
      const sink: PrivacyReportSink = warm ? () => {} : (scope?.sink ?? fallback);
      const optSessionId =
        options &&
        typeof options === 'object' &&
        typeof (options as { sessionId?: unknown }).sessionId === 'string'
          ? (options as { sessionId: string }).sessionId
          : undefined;
      const sid = scope?.sessionId ?? optSessionId;
      return wrapStreamFn(() => currentPrivacyVault(sid), original, sink)(model, context, options);
    };
  }
  if (typeof target.classify !== 'function') return;
  const classify: ClassifyMethod = target.classify.bind(runtime);
  target.classify = (model, context, options) => {
    const scope = scopes.getStore();
    const v = currentPrivacyVault(scope?.sessionId);
    if (!v.active || !context || typeof context !== 'object')
      return classify(model, context, options);
    const sink = scope?.sink ?? fallback;
    const report = new MaskReportBuilder();
    const ctx = context as { state?: unknown };
    const masked = { ...ctx, state: maskDeep(v, ctx.state, report, 'user') };
    // 分类只取概率，不回传正文：拦截在这里等同脱敏
    report.blocked = false;
    if (!report.empty) sink(report.build(), model);
    return classify(model, masked, options);
  };
}
