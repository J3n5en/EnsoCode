import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PluginLogger } from '../services/extensionPlugins/log';
import { PluginLogTail } from '../services/extensionPlugins/logTail';
import {
  deletePluginArtifact,
  listPluginArtifacts,
  parseConfigPatch,
  parsePickPathKind,
  readPluginArtifact,
  readPluginAsset,
  readPluginLogs,
  savePluginArtifact,
  setPluginConfig,
  setPluginViewState,
} from './extensionPlugins';

const info = {
  id: 'art_1',
  pluginId: 'enso.example.notes',
  name: '报告.txt',
  mime: 'text/plain',
  size: 5,
  createdAt: 1,
};

describe('插件 IPC 入参', () => {
  it('配置补丁接受字符串、数字、布尔和 null，拒绝对象与非有限数字', () => {
    expect(parseConfigPatch({ token: 'abc', count: 2, enabled: false, gone: null })).toEqual({
      token: 'abc',
      count: 2,
      enabled: false,
      gone: null,
    });
    expect(parseConfigPatch({ token: { nested: true } })).toBeNull();
    expect(parseConfigPatch({ count: Number.NaN })).toBeNull();
    expect(parseConfigPatch({ count: Number.POSITIVE_INFINITY })).toBeNull();
    expect(parseConfigPatch(['x'])).toBeNull();
  });

  it('非法插件 id 或产出 id 不调用服务，也不读盘', () => {
    const list = vi.fn(() => [info]);
    expect(listPluginArtifacts({ listArtifacts: list }, '../etc/passwd')).toEqual({
      ok: false,
      error: '参数不合法',
    });
    expect(listPluginArtifacts({ listArtifacts: list }, { path: '/tmp/a' })).toEqual({
      ok: false,
      error: '参数不合法',
    });
    expect(list).not.toHaveBeenCalled();
    expect(listPluginArtifacts({ listArtifacts: list }, undefined)).toEqual({
      ok: true,
      artifacts: [info],
    });
    expect(list).toHaveBeenCalledWith(undefined);

    const remove = vi.fn();
    const readPath = vi.fn();
    const readFile = vi.fn();
    expect(deletePluginArtifact({ deleteArtifact: remove }, '../etc/passwd').ok).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(
      readPluginArtifact({ artifactInfo: vi.fn(), artifactPath: readPath }, '/etc/passwd', readFile)
    ).toMatchObject({ ok: false });
    expect(readPath).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('资源先看大小，超限不读取', async () => {
    const readFile = vi.fn(async () => Buffer.from('hi'));
    await expect(
      readPluginAsset('/plugin/ui.js', async () => ({ size: 9 * 1024 * 1024 }), readFile)
    ).resolves.toEqual({ ok: false, error: '资源过大' });
    expect(readFile).not.toHaveBeenCalled();

    await expect(
      readPluginAsset(
        '/plugin/ui.js',
        async () => ({ size: 2 }),
        async () => Buffer.from('hi')
      )
    ).resolves.toEqual({
      ok: true,
      mime: 'text/javascript',
      base64: Buffer.from('hi').toString('base64'),
    });
  });

  it('产出读取只跟服务返回的路径走，超限不回 base64', () => {
    const readFile = vi.fn(() => Buffer.from('hello'));
    const result = readPluginArtifact(
      {
        artifactInfo: () => info,
        artifactPath: (id) => (id === info.id ? '/data/artifacts/art_1' : null),
      },
      info.id,
      readFile
    );
    expect(result).toEqual({ ok: true, info, base64: Buffer.from('hello').toString('base64') });
    expect(readFile).toHaveBeenCalledWith('/data/artifacts/art_1');

    readFile.mockClear();
    const big = readPluginArtifact(
      {
        artifactInfo: () => ({ ...info, size: 9 * 1024 * 1024 }),
        artifactPath: () => '/data/artifacts/art_1',
      },
      info.id,
      readFile
    );
    expect(big).toMatchObject({ ok: false });
    expect(readFile).not.toHaveBeenCalled();
  });

  it('另存只收产出 id；取消和非法 id 都不复制文件', async () => {
    const choose = vi.fn(async (_name: string): Promise<string | null> => '/tmp/out.txt');
    const copy = vi.fn(async () => {});
    const plugins = {
      artifactInfo: (id: string) => (id === info.id ? info : null),
      artifactPath: (id: string) => (id === info.id ? '/data/artifacts/art_1' : null),
    };
    await expect(savePluginArtifact(plugins, '../x', choose, copy)).resolves.toMatchObject({
      ok: false,
    });
    expect(copy).not.toHaveBeenCalled();

    choose.mockResolvedValueOnce(null);
    await expect(savePluginArtifact(plugins, info.id, choose, copy)).resolves.toEqual({
      ok: true,
      cancelled: true,
    });
    expect(copy).not.toHaveBeenCalled();

    choose.mockResolvedValueOnce('/tmp/报告.txt');
    await expect(savePluginArtifact(plugins, info.id, choose, copy)).resolves.toEqual({
      ok: true,
    });
    expect(choose).toHaveBeenCalledWith('报告.txt');
    expect(copy).toHaveBeenCalledWith('/data/artifacts/art_1', '/tmp/报告.txt');
  });

  it('侧栏状态补丁只收字符串和 null', () => {
    const set = vi.fn(() => ({ ok: true }));
    expect(
      setPluginViewState({ viewStateSet: set }, 'enso.example.notes', { a: '1', b: null })
    ).toEqual({
      ok: true,
    });
    expect(set).toHaveBeenCalledWith('enso.example.notes', { a: '1', b: null });
    expect(setPluginViewState({ viewStateSet: set }, '../x', { a: '1' }).ok).toBe(false);
    expect(setPluginViewState({ viewStateSet: set }, 'enso.example.notes', { a: 1 }).ok).toBe(
      false
    );
  });

  it('路径选择只接受 file 或 directory', () => {
    expect(parsePickPathKind('file')).toBe('file');
    expect(parsePickPathKind('directory')).toBe('directory');
    expect(parsePickPathKind('zip')).toBeNull();
    expect(parsePickPathKind('/tmp')).toBeNull();
  });

  describe('插件日志', () => {
    // 审计 J5d：日志文件名直接由 id 拼出（<root>/logs/<id>.log），旧校验只限长度，
    // '../../secret' 就能读到 logs 目录外任意 .log；远端与本机同样可调。
    const withLogger = async (
      run: (
        plugins: { logs: (id: string, options: { file: boolean }) => Promise<string> },
        tmp: string
      ) => Promise<void>
    ) => {
      const tmp = mkdtempSync(join(tmpdir(), 'enso-plugin-logs-'));
      try {
        const logger = new PluginLogger(join(tmp, 'root'));
        logger.append('enso.example.notes', 'info', '插件已启动');
        logger.append('extension-plugins', 'warn', '宿主日志');
        const tail = new PluginLogTail();
        tail.push('enso.example.notes', { at: 0, level: 'info', source: 'stderr', text: '内存' });
        await run(
          {
            logs: vi.fn(async (id: string, options: { file: boolean }) =>
              options.file ? logger.read(id) : tail.text(id)
            ),
          },
          tmp
        );
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };

    it('../ 拼不出 logs 目录外的 .log：不调用服务、不读盘', async () => {
      await withLogger(async (plugins, tmp) => {
        writeFileSync(join(tmp, 'secret.log'), 'TOKEN=sk-secret');
        await expect(readPluginLogs(plugins, '../../secret')).resolves.toEqual({
          ok: false,
          error: '参数不合法',
        });
        expect(plugins.logs).not.toHaveBeenCalled();
      });
    });

    it('合法插件 id 与宿主日志照常读取', async () => {
      await withLogger(async (plugins) => {
        await expect(
          readPluginLogs(plugins, 'enso.example.notes', { file: true })
        ).resolves.toMatchObject({
          ok: true,
          text: expect.stringContaining('插件已启动'),
        });
        await expect(
          readPluginLogs(plugins, 'extension-plugins', { file: true })
        ).resolves.toMatchObject({
          ok: true,
          text: expect.stringContaining('宿主日志'),
        });
      });
    });

    it('默认读内存末尾，只有 file 恰为 true 才读日志文件', async () => {
      await withLogger(async (plugins) => {
        for (const options of [undefined, null, 'file', { file: 'yes' }, { file: 1 }, [true]]) {
          const result = await readPluginLogs(plugins, 'enso.example.notes', options);
          expect(result).toEqual({
            ok: true,
            text: '1970-01-01T00:00:00.000Z [info] [stderr] 内存\n',
          });
        }
        const file = await readPluginLogs(plugins, 'enso.example.notes', { file: true });
        expect(file.ok && file.text).toContain('插件已启动');
        expect(file.ok && file.text).not.toContain('内存');
      });
    });

    it('日志里的密钥打码后才交给界面，显示与复制都拿不到原文', async () => {
      await withLogger(async (plugins) => {
        const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz';
        plugins.logs = vi.fn(async () => `2026-11-06T12:00:00.000Z [error] key ${secret}\n`);
        const result = await readPluginLogs(plugins, 'enso.example.notes');
        expect(result.ok && result.text).toContain('[error] key [REDACTED]');
        expect(JSON.stringify(result)).not.toContain(secret);
      });
    });

    it('超长日志在密钥中间被截断时，剩下的半截也不交给界面', async () => {
      await withLogger(async (plugins) => {
        const tail = new PluginLogTail();
        const text = `${'x'.repeat(1970)}{"apiKey":"opaquevalue1234567890"}`;
        tail.push('enso.example.notes', { at: 0, level: 'info', source: 'console', text });
        plugins.logs = vi.fn(async (id: string) => tail.text(id));
        const result = await readPluginLogs(plugins, 'enso.example.notes');
        expect(result.ok && result.text).toContain('xxx{"apiKey":"[REDACTED]');
        expect(JSON.stringify(result)).not.toContain('opaque');
      });
    });
  });

  it('配置写入把收窄后的补丁交给服务', async () => {
    const set = vi.fn(async () => ({ ok: true }));
    expect(
      await setPluginConfig({ setConfig: set }, 'enso.example.notes', { n: 1, on: true })
    ).toEqual({
      ok: true,
    });
    expect(set).toHaveBeenCalledWith('enso.example.notes', { n: 1, on: true });
    expect(
      (await setPluginConfig({ setConfig: set }, 'enso.example.notes', { n: { bad: true } })).ok
    ).toBe(false);
  });
});
