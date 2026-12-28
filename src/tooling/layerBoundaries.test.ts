import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import pkg from '../../package.json';

const SRC = path.resolve(__dirname, '..');

/**
 * 升级 pi SDK 时必须复检 4 处私有 API 适配与形式化轮次模型：
 * 1. src/agent/supervisor.ts (materializeSessionFile -> _rewriteFile / flushed)
 * 2. src/agent/sessionAdapter.ts (continueSessionActivity -> _startRun / _prepareRun)
 * 3. src/agent/sessionAdapter.ts (steerActiveSession -> _queueSteer / steeringQueue)
 * 4. src/agent/supervisor.ts (installRestartBoundary -> prepareRequest)
 * 5. src/agent/turnPhase.formal.test.ts (Pi 行为模型与 pnpm test:formal)
 */
const VERIFIED_PI_SDK_VERSION = '1.12.0';

/** 现有负责进程桥接/传输层的 service 允许触达 ipcMain，新增业务 service 不得引入 ipcMain */
const SERVICES_IPC_MAIN_ALLOWLIST = new Set([
  'main/services/appCloseConfirm.ts',
  'main/services/appServerMode.ts',
  'main/services/browserHost.ts',
  'main/services/nodeRemote/boundary.ts',
  'main/services/nodeRemote/index.ts',
  'main/services/remoteRenderer/index.ts',
  'main/services/remoteRenderer/ipcRegistry.ts',
]);

const IMPORT_RE =
  /(?:import|export)\s+(?!type\s)[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor') continue;
      out.push(...sourceFiles(full));
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function importsOf(file: string): string[] {
  const source = readFileSync(file, 'utf8');
  return [...source.matchAll(IMPORT_RE)].map((match) => match[1] ?? match[2] ?? '');
}

describe('分层与运行时依赖边界', () => {
  it('renderer 不导入 main、agent 或 electron', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(path.join(SRC, 'renderer'))) {
      for (const spec of importsOf(file)) {
        if (spec.startsWith('@shared/') || spec === '@shared') continue;
        if (
          spec === 'electron' ||
          spec.startsWith('electron/') ||
          /(?:^|\/)(?:main|agent)(?:\/|$)/.test(spec)
        ) {
          offenders.push(`${path.relative(SRC, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('agent worker 不导入 main、renderer 或 electron', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(path.join(SRC, 'agent'))) {
      for (const spec of importsOf(file)) {
        if (spec.startsWith('@shared/') || spec === '@shared') continue;
        if (
          spec === 'electron' ||
          spec.startsWith('electron/') ||
          spec.startsWith('@/') ||
          /(?:^|\/)(?:main|renderer)(?:\/|$)/.test(spec)
        ) {
          offenders.push(`${path.relative(SRC, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('shared/types 不依赖 electron、react 或 node:*', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(path.join(SRC, 'shared/types'))) {
      for (const spec of importsOf(file)) {
        if (
          spec === 'electron' ||
          spec === 'react' ||
          spec.startsWith('react/') ||
          spec.startsWith('node:')
        ) {
          offenders.push(`${path.relative(SRC, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('新增 main/services 业务模块不得耦合 ipcMain', () => {
    const offenders: string[] = [];
    const offendingFiles = new Set<string>();
    for (const file of sourceFiles(path.join(SRC, 'main/services'))) {
      const rel = path.relative(SRC, file).replaceAll('\\', '/');
      if (!/\bipcMain\b/.test(readFileSync(file, 'utf8'))) continue;
      offendingFiles.add(rel);
      if (!SERVICES_IPC_MAIN_ALLOWLIST.has(rel)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
    const stale = [...SERVICES_IPC_MAIN_ALLOWLIST].filter((rel) => !offendingFiles.has(rel));
    expect(stale, 'allowlisted service no longer touches ipcMain; remove it').toEqual([]);
  });

  it('源码不含 TEMP-DEBUG 调试残留', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const rel = path.relative(SRC, file).replaceAll('\\', '/');
      if (rel.startsWith('tooling/')) continue;
      if (readFileSync(file, 'utf8').includes('TEMP-DEBUG')) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it('ESM 源码（main / agent / server）调用 require() 必须声明 createRequire(import.meta.url)', () => {
    const offenders: string[] = [];
    for (const subdir of ['main', 'agent', 'server']) {
      for (const file of sourceFiles(path.join(SRC, subdir))) {
        const source = readFileSync(file, 'utf8');
        if (!/(?<![.\w$])require(?:\.resolve)?\s*\(/.test(source)) continue;
        if (/\b(?:const|let|var)\s+require\s*=\s*createRequire\(import\.meta\.url\)/.test(source)) {
          continue;
        }
        offenders.push(path.relative(SRC, file).replaceAll('\\', '/'));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('pi SDK 版本与私有 API / 形式化模型复检基线一致', () => {
    expect(pkg.dependencies['@earendil-works/pi-coding-agent']).toBe(VERIFIED_PI_SDK_VERSION);
    expect(pkg.dependencies['@earendil-works/pi-agent-core']).toBe(VERIFIED_PI_SDK_VERSION);
  });
});
