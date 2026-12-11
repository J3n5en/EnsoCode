import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { IPC_CHANNELS } from '../shared/types/ipc';

const SRC = path.resolve(__dirname, '..');

/** 仅保留历史遗留的监听常量，新增通道必须在 Main 和 Preload 两侧同时落地 */
const LEGACY_MAIN_UNEMITTED_CHANNELS = new Set([
  'MEMORY_MODEL_PROGRESS',
  'MEMORY_CHAT_MODEL_PROGRESS',
]);

/** 仅向远端节点渲染器下发的推送通道（经 nodeRemote 转发，不走本地 preload） */
const REMOTE_ONLY_CHANNELS = new Set(['NOTIFICATION_SHOW']);

/** 独立浮窗（非 pinned WebContentsView）可直接向自身 webContents 推送 */
const DIRECT_WEBCONTENTS_SEND_ALLOWLIST = new Set(['main/desktop/dropShelf/index.ts']);

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor') continue;
      out.push(...tsFiles(full));
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function readAll(dirs: string[]): string {
  return dirs
    .flatMap((dir) => tsFiles(path.join(SRC, dir)))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}

describe('IPC 跨层契约', () => {
  it('IPC_CHANNELS 命名规范且值唯一', () => {
    const seen = new Map<string, string>();
    const badNames: string[] = [];
    const duplicates: string[] = [];
    for (const [key, value] of Object.entries(IPC_CHANNELS)) {
      if (
        !/^[A-Z][A-Z0-9_]*$/.test(key) ||
        !/^[a-zA-Z][a-zA-Z0-9-]*(?::[a-zA-Z0-9-]+)+$/.test(value)
      ) {
        badNames.push(`${key}=${value}`);
      }
      const prev = seen.get(value);
      if (prev) duplicates.push(`${value} (${prev}, ${key})`);
      seen.set(value, key);
    }
    expect(badNames).toEqual([]);
    expect(duplicates).toEqual([]);
  });

  it('三点式链路完整：每个 IPC_CHANNELS 同时在 Main/Server 与 Preload/Web 使用', () => {
    const mainSource = readAll(['main', 'server']);
    const preloadSource = readAll(['preload', 'web']);
    const missingMain: string[] = [];
    const missingPreload: string[] = [];

    for (const key of Object.keys(IPC_CHANNELS)) {
      const ref = `IPC_CHANNELS.${key}`;
      if (!mainSource.includes(ref) && !LEGACY_MAIN_UNEMITTED_CHANNELS.has(key)) {
        missingMain.push(key);
      }
      if (!preloadSource.includes(ref) && !REMOTE_ONLY_CHANNELS.has(key)) {
        missingPreload.push(key);
      }
    }

    expect(missingMain, 'IPC channel declared without Main/Server handler or emitter').toEqual([]);
    expect(missingPreload, 'IPC channel declared without Preload/Web exposure').toEqual([]);

    const staleLegacy = [...LEGACY_MAIN_UNEMITTED_CHANNELS].filter(
      (key) => !Object.hasOwn(IPC_CHANNELS, key) || mainSource.includes(`IPC_CHANNELS.${key}`)
    );
    const staleRemoteOnly = [...REMOTE_ONLY_CHANNELS].filter(
      (key) => !Object.hasOwn(IPC_CHANNELS, key) || preloadSource.includes(`IPC_CHANNELS.${key}`)
    );
    expect(staleLegacy, 'allowlisted channel is now wired in Main or gone; remove it').toEqual([]);
    expect(staleRemoteOnly, 'allowlisted channel is now in Preload or gone; remove it').toEqual([]);
  });

  it('src/main/ipc/*.ts 导出的所有 register* 均已注册', () => {
    const entrySource = [
      readFileSync(path.join(SRC, 'main/ipc/index.ts'), 'utf8'),
      readFileSync(path.join(SRC, 'main/ipc/desktop.ts'), 'utf8'),
      readFileSync(path.join(SRC, 'main/index.ts'), 'utf8'),
    ].join('\n');
    const unregistered: string[] = [];

    for (const file of tsFiles(path.join(SRC, 'main/ipc'))) {
      const base = path.basename(file);
      if (base === 'index.ts' || base === 'desktop.ts') continue;
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/export function (register\w+)/g)) {
        if (!entrySource.includes(match[1])) {
          unregistered.push(`${path.relative(SRC, file)}:${match[1]}`);
        }
      }
    }
    expect(unregistered).toEqual([]);
  });

  it('ipcMain 与 preload 不允许写字符串字面量通道名', () => {
    const offenders: string[] = [];
    for (const file of [
      ...tsFiles(path.join(SRC, 'main')),
      ...tsFiles(path.join(SRC, 'server')),
      ...tsFiles(path.join(SRC, 'preload')),
    ]) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(
        /\b(?:ipcMain|ipcRenderer)\.(?:handle|on|once|send)\(\s*['"][^'"]+['"]/g
      )) {
        const line = source.slice(0, match.index).split('\n').length;
        offenders.push(`${path.relative(SRC, file)}:${line} ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('src/main/ipc/*.ts 的 handler 入参（除 event 外）一律声明为 unknown', () => {
    const offenders: string[] = [];
    for (const file of tsFiles(path.join(SRC, 'main/ipc'))) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(
        /ipcMain\.(?:handle|on)\(\s*[^,]+,\s*(?:async\s*)?\(([^)]*)\)/g
      )) {
        const params = match[1]
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        for (const param of params.slice(1)) {
          const typeAnnotation = param.includes(':') ? param.split(':', 2)[1].trim() : '';
          const validType = param.startsWith('...')
            ? typeAnnotation === 'unknown[]'
            : typeAnnotation === 'unknown';
          if (!validType) {
            const line = source.slice(0, match.index).split('\n').length;
            offenders.push(`${path.relative(SRC, file)}:${line} (${param})`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('preload 不暴露通用动态通道调用入口', () => {
    const preload = readFileSync(path.join(SRC, 'preload/index.ts'), 'utf8');
    const dynamicCalls = [
      ...preload.matchAll(
        /ipcRenderer\.(?:invoke|send|on)\(\s*(?!IPC_CHANNELS\.|[A-Z][A-Z0-9_]*\b)([^,\s)]+)/g
      ),
    ].map((match) => match[0]);
    expect(dynamicCalls).toEqual([]);
  });

  it('Main 不直接调 win.webContents.send（统一走 sendToWindow / sendToAllWindows）', () => {
    const offenders: string[] = [];
    const offendingFiles = new Set<string>();
    for (const file of tsFiles(path.join(SRC, 'main'))) {
      const rel = path.relative(SRC, file).replaceAll('\\', '/');
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/\.webContents\.send\s*\(/g)) {
        offendingFiles.add(rel);
        if (DIRECT_WEBCONTENTS_SEND_ALLOWLIST.has(rel)) continue;
        const line = source.slice(0, match.index).split('\n').length;
        offenders.push(`${rel}:${line}`);
      }
    }
    expect(offenders).toEqual([]);
    const stale = [...DIRECT_WEBCONTENTS_SEND_ALLOWLIST].filter((rel) => !offendingFiles.has(rel));
    expect(stale, 'allowlisted file no longer calls webContents.send; remove it').toEqual([]);
  });
});
