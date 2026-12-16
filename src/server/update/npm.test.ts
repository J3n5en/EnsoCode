import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { globalNpmInstaller } from './npm';

const calls: string[][] = [];
let globalRoot = '';

vi.mock('node:child_process', () => ({
  execFileSync: () => globalRoot,
  execFile: (_cmd: string, args: string[], _opts: unknown, done: (error: null) => void) => {
    calls.push(args);
    done(null);
  },
}));

const registryOf = (args: string[]) => {
  const i = args.findIndex((arg) => arg === '--registry' || arg.startsWith('--registry='));
  if (i < 0) return undefined;
  return args[i] === '--registry' ? args[i + 1] : args[i].slice('--registry='.length);
};

beforeEach(() => {
  calls.length = 0;
  globalRoot = path.join(mkdtempSync(path.join(tmpdir(), 'enso-npm-')), 'lib/node_modules');
  mkdirSync(path.join(globalRoot, '@ensocode/server'), { recursive: true });
});

describe('globalNpmInstaller', () => {
  it('预取强制重新校验元数据，预取和安装都走检查更新用的同一个 registry', async () => {
    const npm = globalNpmInstaller(
      path.join(globalRoot, '@ensocode/server'),
      'http://registry.test'
    );
    await npm?.prefetch('@ensocode/server@1.2.3');
    await npm?.install('@ensocode/server@1.2.3');
    const [prefetch, install] = calls;
    expect(prefetch).toEqual(expect.arrayContaining(['cache', 'add', '@ensocode/server@1.2.3']));
    expect(prefetch).toContain('--prefer-online');
    expect(registryOf(prefetch)).toBe('http://registry.test');
    expect(install).toEqual(expect.arrayContaining(['install', '-g', '@ensocode/server@1.2.3']));
    expect(registryOf(install)).toBe('http://registry.test');
  });
});
