import { existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { app } from '@platform';
import { offeredAgyModels, parseAgyModels } from '@shared/agy/catalog';
import { AGY_PROVIDER_ID } from '@shared/agy/constants';
import type { AgyAuthStatus, AgyModelOption } from '@shared/agy/types';
import { version } from '../../../package.json';
import {
  agyChildEnv,
  agyCommandArgs,
  agyOnPath,
  agySupportsAcpFlag,
  resolveAgyBinary,
} from '../../agent/agy/launch';
import { probeAgyAuth } from '../../agent/agy/probe';
import { readJson, writeJsonAtomic } from './bots/files';

/** 上次登录态探测拿到的模型清单；与登录状态分开存，重启后状态未知也能先列出模型。 */
const MODELS_CACHE_NAME = 'agy-models-cache.json';

let cached: AgyAuthStatus = { status: 'unknown' };
/** 上次得出明确结论的时间；探测超时（unknown）不算结论，下次调用照常重探。 */
let cachedAt = 0;
/** 已登录缓存的保鲜期：放宽到 5 分钟，减少窗口聚焦频繁后台拉起 agy acp 探测。 */
export const AGY_AUTH_TTL_MS = 5 * 60_000;
let inflight: Promise<AgyAuthStatus> | undefined;
let persisted: AgyModelOption[] | undefined;

function modelsCachePath(): string {
  return join(app.getPath('userData'), MODELS_CACHE_NAME);
}

/** 首次取用时读盘（Main 启动后第一次推 worker / 列 provider 时）；缺文件、坏文件当空清单。 */
function persistedModels(): AgyModelOption[] {
  if (persisted === undefined) {
    const raw = readJson(modelsCachePath());
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : undefined;
    persisted = parseAgyModels((row as { models?: unknown } | undefined)?.models);
  }
  return persisted;
}

/** 只在登录态探测后调用：每次都重写。未登录 / 未安装不碰文件，存量会话仍可能引用这些模型。 */
function persistModels(models: AgyModelOption[]): void {
  persisted = models;
  try {
    writeJsonAtomic(modelsCachePath(), { models });
  } catch {
    // 缓存是派生数据；写失败只影响下次启动前的清单
  }
}

export function cachedAgyAuth(): AgyAuthStatus {
  return cached;
}

/** agy cli 被移除：丢掉登录态与落盘清单。每次设置写入都会调，已清过就不再碰盘。 */
export function forgetAgyProbe(): void {
  cached = { status: 'unknown' };
  cachedAt = 0;
  if (persisted !== undefined && persisted.length === 0) return;
  persisted = [];
  try {
    rmSync(modelsCachePath(), { force: true });
  } catch {
    // 缓存是派生数据；删不掉时 added=false 已让它不再被列出
  }
}

/** 不探测：登录态用实时清单，状态未知用落盘清单，明确不可用时为空。 */
export function cachedAgyModels(): AgyModelOption[] {
  return offeredAgyModels(cached, persistedModels());
}

/**
 * 显式探测。设置页打开、重新检测、会话 -32000 才能调用；缓存未知时会真的 spawn agy。
 * 窗口聚焦用 revalidateAgyAuth。
 */
export function detectAgyAuth(binaryPath: string, refresh: boolean): Promise<AgyAuthStatus> {
  if (!refresh && cached.status !== 'unknown' && !staleSignedIn()) return Promise.resolve(cached);
  if (inflight) return inflight;
  inflight = run(binaryPath).finally(() => {
    inflight = undefined;
  });
  return inflight;
}

/**
 * 窗口聚焦重检：只重探过了 TTL 的 signed-in 缓存（约 1 秒，只有 initialize + session/new，
 * 不发 prompt、不占额度），多窗口同时聚焦共用一次探测。缓存未知、已登出、未安装一律只读缓存：
 * 未登录的 agy 会反复尝试打开浏览器，agy 未添加时缓存每次被 forgetAgyProbe 清空。
 */
export function revalidateAgyAuth(binaryPath: string): Promise<AgyAuthStatus> {
  return staleSignedIn() ? detectAgyAuth(binaryPath, true) : Promise.resolve(cached);
}

function staleSignedIn(): boolean {
  return cached.status === 'signed-in' && Date.now() - cachedAt >= AGY_AUTH_TTL_MS;
}

async function run(binaryPath: string): Promise<AgyAuthStatus> {
  const binary = resolveAgyBinary({
    configured: binaryPath,
    pathHit: agyOnPath(),
    home: os.homedir(),
    exists: existsSync,
  });
  if (!binary) {
    cached = { status: 'not-installed' };
    cachedAt = Date.now();
    return cached;
  }
  cached = await probeAgyAuth({
    command: binary,
    args: agyCommandArgs(false, {
      disableDefaultCustomizations: agySupportsAcpFlag(binary, '--include-default-customizations'),
    }),
    env: agyChildEnv(process.env),
    clientVersion: version,
  });
  if (cached.status !== 'unknown') cachedAt = Date.now();
  if (cached.status === 'signed-in') persistModels(cached.models);
  return cached;
}

export function agyProviderId(): string {
  return AGY_PROVIDER_ID;
}
