import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cursorSdkEntryFile,
  cursorSdkInstallDir,
  isCursorSdkInstalled,
  loadCursorSdkModule,
  resetCursorSdkLoaderForTests,
} from '../../agent/cursorSdk/sdkLoader';
import {
  CURSOR_SDK_PACKAGES,
  cursorSdkPlatformPackage,
  cursorSdkStatus,
  installCursorSdk,
  uninstallCursorSdk,
} from './cursorSdkInstall';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-cursor-sdk-test-'));
  tempDirs.push(dir);
  return dir;
}

function tarHeader(name: string, size: number, type = '0'): Buffer {
  const buf = Buffer.alloc(512, 0);
  buf.write(name, 0, 100, 'utf8');
  buf.write('0000644\0', 100, 8, 'utf8');
  buf.write('0000000\0', 108, 8, 'utf8');
  buf.write('0000000\0', 116, 8, 'utf8');
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
  buf.write('00000000000\0', 136, 12, 'utf8');
  buf.fill(0x20, 148, 156);
  buf.write(type, 156, 1, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += buf[i] ?? 0;
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
  return buf;
}

function buildTgz(
  files: Record<string, string>,
  extraRawEntries: Array<{ name: string; body: string; type?: string }> = []
): {
  tgz: Buffer;
  integrity: string;
} {
  const chunks: Buffer[] = [];
  for (const [rel, content] of Object.entries(files)) {
    const body = Buffer.from(content, 'utf8');
    chunks.push(tarHeader(`package/${rel}`, body.length));
    chunks.push(body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  for (const raw of extraRawEntries) {
    const body = Buffer.from(raw.body, 'utf8');
    chunks.push(tarHeader(raw.name, body.length, raw.type ?? '0'));
    chunks.push(body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  const tgz = gzipSync(Buffer.concat(chunks));
  const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  return { tgz, integrity };
}

afterEach(() => {
  resetCursorSdkLoaderForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('cursorSdkInstall', () => {
  it('maps supported platforms including win32-arm64 fallback and rejects unsupported ones', () => {
    expect(cursorSdkPlatformPackage('win32', 'x64')?.name).toBe('@cursor/sdk-win32-x64');
    expect(cursorSdkPlatformPackage('win32', 'arm64')?.name).toBe('@cursor/sdk-win32-x64');
    expect(cursorSdkPlatformPackage('darwin', 'arm64')?.name).toBe('@cursor/sdk-darwin-arm64');
    expect(cursorSdkPlatformPackage('linux', 'x64')?.name).toBe('@cursor/sdk-linux-x64');
    expect(cursorSdkPlatformPackage('freebsd', 'x64')).toBeNull();
    expect(cursorSdkStatus(makeTempDir(), 'freebsd', 'x64')).toEqual({
      supported: false,
      installed: false,
      version: CURSOR_SDK_PACKAGES.version,
    });
  });

  it('rejects version segment traversal in cursorSdkInstallDir', () => {
    const root = makeTempDir();
    expect(() => cursorSdkInstallDir(root, '../escape')).toThrow(/escapes/);
  });

  it('installs all runtime packages, loads the SDK module dynamically, and uninstalls cleanly', async () => {
    const root = makeTempDir();
    const fakeBundles = new Map<string, { tgz: Buffer; integrity: string }>([
      [
        '@cursor/sdk',
        buildTgz({
          'package.json': '{"name":"@cursor/sdk","version":"1.5.2","type":"module"}',
          'dist/esm/index.js': 'export const Cursor = { tag: "fake-sdk-loaded" };',
        }),
      ],
      [
        '@statsig/js-client',
        buildTgz({ 'package.json': '{"name":"@statsig/js-client","version":"3.31.0"}' }),
      ],
      [
        '@statsig/client-core',
        buildTgz({ 'package.json': '{"name":"@statsig/client-core","version":"3.31.0"}' }),
      ],
      ['zod', buildTgz({ 'package.json': '{"name":"zod","version":"4.4.3"}' })],
      [
        '@cursor/sdk-win32-x64',
        buildTgz({
          'package.json': '{"name":"@cursor/sdk-win32-x64","version":"1.5.2"}',
          'bin/rg.exe': 'MZ',
        }),
      ],
    ]);

    expect(cursorSdkStatus(root, 'win32', 'x64').installed).toBe(false);

    await installCursorSdk({
      agentDataDir: root,
      platform: 'win32',
      arch: 'x64',
      packagesOverride: [...fakeBundles.entries()].map(([name, item]) => ({
        name,
        tarballPath: `/${name.replace('/', '-')}.tgz`,
        integrity: item.integrity,
      })),
      registries: ['https://primary.invalid', 'https://mirror.example'],
      fetch: async (url) => {
        if (url.startsWith('https://primary.invalid')) {
          throw new Error('primary timeout');
        }
        for (const [name, item] of fakeBundles.entries()) {
          if (url.endsWith(`/${name.replace('/', '-')}.tgz`)) {
            return new Response(new Uint8Array(item.tgz), { status: 200 });
          }
        }
        return new Response('not found', { status: 404 });
      },
    });

    expect(isCursorSdkInstalled(root, 'win32', 'x64')).toBe(true);
    expect(cursorSdkStatus(root, 'win32', 'x64').installed).toBe(true);
    expect(fs.existsSync(cursorSdkEntryFile(cursorSdkInstallDir(root)))).toBe(true);

    const mod = (await loadCursorSdkModule(root, {
      platform: 'win32',
      arch: 'x64',
    })) as unknown as {
      Cursor: { tag: string };
    };
    expect(mod.Cursor.tag).toBe('fake-sdk-loaded');

    await uninstallCursorSdk(root);
    expect(cursorSdkStatus(root, 'win32', 'x64').installed).toBe(false);
  });

  it('rejects corrupted tarballs on sha512 mismatch and tar path traversal', async () => {
    const root = makeTempDir();
    const valid = buildTgz({ 'package.json': '{}' });

    await expect(
      installCursorSdk({
        agentDataDir: root,
        platform: 'win32',
        arch: 'x64',
        packagesOverride: [
          {
            name: '@cursor/sdk',
            tarballPath: '/sdk.tgz',
            integrity:
              'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
          },
        ],
        registries: ['https://mirror.example'],
        fetch: async () => new Response(new Uint8Array(valid.tgz), { status: 200 }),
      })
    ).rejects.toThrow(/integrity mismatch/i);

    const traversal = buildTgz({ 'package.json': '{}' }, [
      { name: 'package/../../evil.txt', body: 'pwn' },
    ]);
    await expect(
      installCursorSdk({
        agentDataDir: root,
        platform: 'win32',
        arch: 'x64',
        packagesOverride: [
          {
            name: '@cursor/sdk',
            tarballPath: '/sdk.tgz',
            integrity: traversal.integrity,
          },
        ],
        registries: ['https://mirror.example'],
        fetch: async () => new Response(new Uint8Array(traversal.tgz), { status: 200 }),
      })
    ).rejects.toThrow(/escapes/i);

    expect(isCursorSdkInstalled(root, 'win32', 'x64')).toBe(false);
  });

  it('falls back to the next registry when the first one never answers', async () => {
    const root = makeTempDir();
    const bundle = buildTgz({ 'package.json': '{"name":"@cursor/sdk"}' });
    const hits: string[] = [];
    const dest = await installCursorSdk({
      agentDataDir: root,
      platform: 'win32',
      arch: 'x64',
      packagesOverride: [
        { name: '@cursor/sdk', tarballPath: '/sdk.tgz', integrity: bundle.integrity },
      ],
      registries: ['https://stalled.example', 'https://mirror.example'],
      timeouts: { responseMs: 50, bodyMs: 1000 },
      fetch: (url, init) => {
        hits.push(url);
        if (url.startsWith('https://stalled.example')) {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal.reason), {
              once: true,
            });
          });
        }
        return Promise.resolve(new Response(new Uint8Array(bundle.tgz), { status: 200 }));
      },
    });

    expect(hits).toEqual(['https://stalled.example/sdk.tgz', 'https://mirror.example/sdk.tgz']);
    expect(fs.existsSync(path.join(dest, 'node_modules', '@cursor', 'sdk', 'package.json'))).toBe(
      true
    );
  });

  it('reports a timeout when every registry stalls', async () => {
    await expect(
      installCursorSdk({
        agentDataDir: makeTempDir(),
        platform: 'win32',
        arch: 'x64',
        packagesOverride: [{ name: '@cursor/sdk', tarballPath: '/sdk.tgz', integrity: 'sha512-x' }],
        registries: ['https://stalled.example'],
        timeouts: { responseMs: 20, bodyMs: 1000 },
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal.reason), {
              once: true,
            });
          }),
      })
    ).rejects.toThrow(/timed out/);
  });

  describe('upgrade order', () => {
    const bundle = buildTgz({ 'package.json': '{"name":"@cursor/sdk","version":"new"}' });
    const install = (root: string) =>
      installCursorSdk({
        agentDataDir: root,
        platform: 'win32',
        arch: 'x64',
        packagesOverride: [
          { name: '@cursor/sdk', tarballPath: '/sdk.tgz', integrity: bundle.integrity },
        ],
        registries: ['https://registry.example'],
        fetch: async () => new Response(new Uint8Array(bundle.tgz), { status: 200 }),
      });
    const seedVersion = (root: string, version: string) => {
      const dir = cursorSdkInstallDir(root, version);
      fs.mkdirSync(path.join(dir, 'node_modules', '@cursor', 'sdk'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', '@cursor', 'sdk', 'package.json'), 'old');
      fs.writeFileSync(path.join(dir, '.ready'), 'old');
      return dir;
    };
    const failTmpRename = () => {
      const real = fs.renameSync;
      return vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (path.basename(String(from)).startsWith('.tmp-')) {
          throw Object.assign(new Error('EPERM: rename'), { code: 'EPERM' });
        }
        real(from, to);
      });
    };
    afterEach(() => vi.restoreAllMocks());

    it('keeps the previous version when moving the new one into place fails', async () => {
      const root = makeTempDir();
      const older = seedVersion(root, '0.0.1');
      const current = seedVersion(root, CURSOR_SDK_PACKAGES.version);
      failTmpRename();

      await expect(install(root)).rejects.toThrow(/EPERM/);

      expect(fs.existsSync(path.join(older, '.ready'))).toBe(true);
      expect(
        fs.readFileSync(
          path.join(current, 'node_modules', '@cursor', 'sdk', 'package.json'),
          'utf8'
        )
      ).toBe('old');
      expect(fs.readdirSync(path.dirname(current)).sort()).toEqual(
        ['0.0.1', CURSOR_SDK_PACKAGES.version].sort()
      );
    });

    it('replaces the same version and removes older ones only after the new one is in place', async () => {
      const root = makeTempDir();
      seedVersion(root, '0.0.1');
      const current = seedVersion(root, CURSOR_SDK_PACKAGES.version);

      const dest = await install(root);

      expect(dest).toBe(current);
      expect(
        fs.readFileSync(path.join(dest, 'node_modules', '@cursor', 'sdk', 'package.json'), 'utf8')
      ).toContain('"version":"new"');
      expect(fs.readdirSync(path.dirname(dest))).toEqual([CURSOR_SDK_PACKAGES.version]);
    });
  });
});
