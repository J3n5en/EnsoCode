import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgyAuthStatus } from '@shared/agy/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userData: '',
  binary: '/usr/local/bin/agy' as string | undefined,
  probe: vi.fn<() => Promise<AgyAuthStatus>>(),
}));

vi.mock('@platform', () => ({ app: { getPath: () => mocks.userData } }));
vi.mock('../../agent/agy/launch', () => ({
  agyChildEnv: () => ({}),
  agyCommandArgs: () => ['acp'],
  agyOnPath: () => undefined,
  agySupportsAcpFlag: () => true,
  resolveAgyBinary: () => mocks.binary,
}));
vi.mock('../../agent/agy/probe', () => ({ probeAgyAuth: () => mocks.probe() }));

const CACHE = 'agy-models-cache.json';
const models = [
  { id: 'gemini-3-pro', name: 'Gemini 3 Pro' },
  { id: 'gemini-3-flash', name: 'Gemini 3 Flash' },
];

/** 每次重新 import 等于一次 Main 重启：内存缓存清空，只剩磁盘文件。 */
async function boot() {
  vi.resetModules();
  return import('./agyProbe');
}

function cacheFile(): string {
  return path.join(mocks.userData, CACHE);
}

beforeEach(() => {
  mocks.userData = mkdtempSync(path.join(tmpdir(), 'enso-agy-models-'));
  mocks.binary = '/usr/local/bin/agy';
  mocks.probe.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('登录态缓存 TTL', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  it('过了 TTL 的 signed-in 缓存在 refresh=false 时也会重探，拿到新账号的模型', async () => {
    const first = [{ id: 'acc-a-model', name: 'Account A Model' }];
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models: first });
    const probe = await boot();
    await probe.detectAgyAuth('', false);
    expect(probe.cachedAgyModels()).toEqual(first);

    mocks.probe.mockClear();
    const next = [{ id: 'acc-b-model', name: 'Account B Model' }];
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models: next });
    vi.setSystemTime(1_000_000 + probe.AGY_AUTH_TTL_MS + 1);
    const status = await probe.detectAgyAuth('', false);
    expect(mocks.probe).toHaveBeenCalledOnce();
    expect(status).toMatchObject({ status: 'signed-in', models: next });
    expect(probe.cachedAgyModels()).toEqual(next);
  });

  it('TTL 过期后探测到登出：状态转为 signed-out，清单为空，落盘文件不动', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    const probe = await boot();
    await probe.detectAgyAuth('', false);
    const before = readFileSync(cacheFile(), 'utf8');

    mocks.probe.mockResolvedValue({ status: 'signed-out', version: '1.5.18' });
    vi.setSystemTime(1_000_000 + probe.AGY_AUTH_TTL_MS + 1);
    await expect(probe.detectAgyAuth('', false)).resolves.toEqual({
      status: 'signed-out',
      version: '1.5.18',
    });
    expect(probe.cachedAgyModels()).toEqual([]);
    expect(readFileSync(cacheFile(), 'utf8')).toBe(before);
  });

  it('TTL 过期后探测超时（unknown）：缓存回退到 unknown，清单仍用上次落盘的', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    const probe = await boot();
    await probe.detectAgyAuth('', false);

    mocks.probe.mockResolvedValue({ status: 'unknown' });
    vi.setSystemTime(1_000_000 + probe.AGY_AUTH_TTL_MS + 1);
    await expect(probe.detectAgyAuth('', false)).resolves.toEqual({ status: 'unknown' });
    expect(probe.cachedAgyModels()).toEqual(models);
  });

  it('TTL 窗口内的 refresh=false 不重新探测', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    const probe = await boot();
    await probe.detectAgyAuth('', true);
    mocks.probe.mockClear();
    vi.setSystemTime(1_000_000 + probe.AGY_AUTH_TTL_MS - 1000);
    const first = await probe.detectAgyAuth('', false);
    const second = await probe.detectAgyAuth('', false);
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(first).toMatchObject({ status: 'signed-in' });
    expect(second).toBe(first);
  });

  it('signed-out 缓存不过期：登出状态不会自动重探', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-out', version: '1.5.18' });
    const probe = await boot();
    await probe.detectAgyAuth('', true);
    mocks.probe.mockClear();
    vi.setSystemTime(1_000_000 + probe.AGY_AUTH_TTL_MS + 1);
    await expect(probe.detectAgyAuth('', false)).resolves.toEqual({
      status: 'signed-out',
      version: '1.5.18',
    });
    expect(mocks.probe).not.toHaveBeenCalled();
  });
});

describe('窗口聚焦重检（revalidate）只重探过期的 signed-in', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  it('启动后缓存未知：反复聚焦也不拉起 agy', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-out', version: '1.5.18' });
    const probe = await boot();
    await expect(probe.revalidateAgyAuth('')).resolves.toEqual({ status: 'unknown' });
    await expect(probe.revalidateAgyAuth('')).resolves.toEqual({ status: 'unknown' });
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it('agy 未添加（缓存每次被 forget 清空）：聚焦不拉起 agy', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    const probe = await boot();
    await probe.detectAgyAuth('', true);
    mocks.probe.mockClear();
    probe.forgetAgyProbe();
    vi.setSystemTime(1_000_000 + probe.AGY_AUTH_TTL_MS + 1);
    await probe.revalidateAgyAuth('');
    await probe.revalidateAgyAuth('');
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it('过期 signed-in 重探超时后回到未知：之后聚焦不再反复重探', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    const probe = await boot();
    await probe.detectAgyAuth('', true);
    mocks.probe.mockClear();
    mocks.probe.mockResolvedValue({ status: 'unknown' });
    vi.setSystemTime(1_000_000 + probe.AGY_AUTH_TTL_MS + 1);
    await expect(probe.revalidateAgyAuth('')).resolves.toEqual({ status: 'unknown' });
    await probe.revalidateAgyAuth('');
    await probe.revalidateAgyAuth('');
    expect(mocks.probe).toHaveBeenCalledOnce();
    expect(probe.cachedAgyModels()).toEqual(models);
  });

  it('过期 signed-in：多窗口同时聚焦只拉起一次 agy，拿到新账号清单', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    const probe = await boot();
    await probe.detectAgyAuth('', true);
    mocks.probe.mockClear();
    const next = [{ id: 'acc-b-model', name: 'Account B Model' }];
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models: next });
    vi.setSystemTime(1_000_000 + probe.AGY_AUTH_TTL_MS - 1);
    await probe.revalidateAgyAuth('');
    expect(mocks.probe).not.toHaveBeenCalled();

    vi.setSystemTime(1_000_000 + probe.AGY_AUTH_TTL_MS + 1);
    const results = await Promise.all([
      probe.revalidateAgyAuth(''),
      probe.revalidateAgyAuth(''),
      probe.revalidateAgyAuth(''),
    ]);
    expect(mocks.probe).toHaveBeenCalledOnce();
    for (const status of results) expect(status).toMatchObject({ models: next });
    expect(probe.cachedAgyModels()).toEqual(next);
  });
});

describe('agy 模型清单落盘', () => {
  it('没有缓存文件时只有空清单，且不触发探测', async () => {
    const probe = await boot();
    expect(probe.cachedAgyModels()).toEqual([]);
    expect(probe.cachedAgyAuth()).toEqual({ status: 'unknown' });
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it('登录态探测写入文件，重启后不探测就能取回模型', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    const first = await boot();
    await first.detectAgyAuth('', true);
    expect(JSON.parse(readFileSync(cacheFile(), 'utf8')).models).toEqual(models);

    mocks.probe.mockClear();
    const second = await boot();
    expect(second.cachedAgyAuth()).toEqual({ status: 'unknown' });
    expect(second.cachedAgyModels()).toEqual(models);
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it('每次登录态探测都重写文件', async () => {
    const probe = await boot();
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    await probe.detectAgyAuth('', true);
    const next = [{ id: 'gemini-4', name: 'Gemini 4' }];
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.19', models: next });
    await probe.detectAgyAuth('', true);
    expect(probe.cachedAgyModels()).toEqual(next);
    expect((await boot()).cachedAgyModels()).toEqual(next);
  });

  it('坏文件当空清单', async () => {
    for (const content of ['{not json', '[]', '{"models":"x"}', 'null', '']) {
      writeFileSync(cacheFile(), content);
      expect((await boot()).cachedAgyModels()).toEqual([]);
    }
    writeFileSync(cacheFile(), JSON.stringify({ models: [{ id: 'ok' }, { id: '' }, 5] }));
    expect((await boot()).cachedAgyModels()).toEqual([{ id: 'ok', name: 'ok' }]);
  });

  it('未登录 / 未安装不改文件：本次只给默认，重启后状态未知仍给上次清单', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    await (await boot()).detectAgyAuth('', true);
    const before = readFileSync(cacheFile(), 'utf8');

    const signedOut = await boot();
    mocks.probe.mockResolvedValue({ status: 'signed-out', version: '1.5.18' });
    await signedOut.detectAgyAuth('', true);
    expect(signedOut.cachedAgyModels()).toEqual([]);
    expect(readFileSync(cacheFile(), 'utf8')).toBe(before);

    const missing = await boot();
    mocks.binary = undefined;
    await missing.detectAgyAuth('', true);
    expect(missing.cachedAgyAuth()).toEqual({ status: 'not-installed' });
    expect(missing.cachedAgyModels()).toEqual([]);
    expect(readFileSync(cacheFile(), 'utf8')).toBe(before);

    expect((await boot()).cachedAgyModels()).toEqual(models);
  });

  it('探测超时（unknown）仍提供上次登录探测的清单', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    const probe = await boot();
    await probe.detectAgyAuth('', true);
    mocks.probe.mockResolvedValue({ status: 'unknown' });
    await probe.detectAgyAuth('', true);
    expect(probe.cachedAgyModels()).toEqual(models);
  });

  it('写文件失败不影响探测结果', async () => {
    mocks.userData = path.join(cacheFileParentThatIsAFile(), 'nested');
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    const probe = await boot();
    await expect(probe.detectAgyAuth('', true)).resolves.toMatchObject({ status: 'signed-in' });
    expect(probe.cachedAgyModels()).toEqual(models);
    expect(existsSync(path.join(mocks.userData, CACHE))).toBe(false);
  });

  it('移除 agy 后清掉落盘清单和登录态，重启也不再列出模型', async () => {
    mocks.probe.mockResolvedValue({ status: 'signed-in', version: '1.5.18', models });
    const probe = await boot();
    await probe.detectAgyAuth('', true);
    expect(existsSync(cacheFile())).toBe(true);

    probe.forgetAgyProbe();
    probe.forgetAgyProbe();
    expect(existsSync(cacheFile())).toBe(false);
    expect(probe.cachedAgyAuth()).toEqual({ status: 'unknown' });
    expect(probe.cachedAgyModels()).toEqual([]);
    expect((await boot()).cachedAgyModels()).toEqual([]);
  });
});

function cacheFileParentThatIsAFile(): string {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'enso-agy-blocked-')), 'blocker');
  writeFileSync(file, '');
  return file;
}
