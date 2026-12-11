import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_ICON_MAX_SOURCE_BYTES } from '@shared/appIcon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppIconHost } from './appIcon';

type Service = typeof import('./appIcon');

const RENDERED = Buffer.from('rendered-png');

function fakeHost(): AppIconHost & { applied: (Buffer | null)[] } {
  const applied: (Buffer | null)[] = [];
  return {
    applied,
    render: vi.fn((source: Buffer) =>
      source.toString() === 'bad'
        ? { ok: false as const, reason: 'unreadable' as const }
        : { ok: true as const, png: RENDERED }
    ),
    apply: (png) => {
      applied.push(png);
    },
    previewDataUrl: (png) => `data:image/png;base64,${png.toString('base64')}`,
  };
}

async function freshService(): Promise<Service> {
  vi.resetModules();
  return import('./appIcon');
}

let root: string;
let userData: string;

function sourceFile(name: string, content: Buffer | string): string {
  const file = join(root, name);
  writeFileSync(file, content);
  return file;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'enso-app-icon-'));
  userData = join(root, 'userData');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('app icon service', () => {
  it('stores the rendered icon, applies it and reports a preview', async () => {
    const service = await freshService();
    const host = fakeHost();
    service.setAppIconHost(host);

    const result = service.setCustomAppIconFromPath(userData, sourceFile('a.png', 'source'));

    const preview = `data:image/png;base64,${RENDERED.toString('base64')}`;
    expect(result).toEqual({ ok: true, state: { custom: true, preview } });
    expect(readFileSync(service.appIconFilePath(userData))).toEqual(RENDERED);
    expect(host.applied).toEqual([RENDERED]);
    expect(service.getActiveAppIconPng()).toEqual(RENDERED);
    expect(service.readAppIconState(userData)).toEqual({ custom: true, preview });
  });

  it('applies the stored icon again after a restart', async () => {
    const first = await freshService();
    first.setAppIconHost(fakeHost());
    first.setCustomAppIconFromPath(userData, sourceFile('a.png', 'source'));

    const restarted = await freshService();
    const host = fakeHost();
    restarted.setAppIconHost(host);
    expect(restarted.getActiveAppIconPng()).toBeNull();

    restarted.applyStoredAppIcon(userData);

    expect(host.applied).toEqual([RENDERED]);
    expect(restarted.getActiveAppIconPng()).toEqual(RENDERED);
  });

  it('does nothing at startup without a stored icon', async () => {
    const service = await freshService();
    const host = fakeHost();
    service.setAppIconHost(host);

    service.applyStoredAppIcon(userData);
    mkdirSync(join(userData, 'app-icon'), { recursive: true });
    writeFileSync(service.appIconFilePath(userData), '');
    service.applyStoredAppIcon(userData);

    expect(host.applied).toEqual([]);
    expect(service.getActiveAppIconPng()).toBeNull();
    expect(service.readAppIconState(userData)).toEqual({ custom: false, preview: null });
  });

  it('reset removes the stored icon and restores the default', async () => {
    const service = await freshService();
    const host = fakeHost();
    service.setAppIconHost(host);
    service.setCustomAppIconFromPath(userData, sourceFile('a.png', 'source'));

    const result = service.resetCustomAppIcon(userData);

    expect(result).toEqual({ ok: true, state: { custom: false, preview: null } });
    expect(existsSync(service.appIconFilePath(userData))).toBe(false);
    expect(host.applied).toEqual([RENDERED, null]);
    expect(service.getActiveAppIconPng()).toBeNull();
    expect(service.readAppIconState(userData)).toEqual({ custom: false, preview: null });
    expect(service.resetCustomAppIcon(userData).ok).toBe(true);
  });

  it('rejects oversized files before reading them', async () => {
    const service = await freshService();
    const host = fakeHost();
    service.setAppIconHost(host);
    const big = sourceFile('big.png', Buffer.alloc(APP_ICON_MAX_SOURCE_BYTES + 1));

    expect(service.setCustomAppIconFromPath(userData, big)).toEqual({
      ok: false,
      reason: 'too-large',
    });
    expect(host.render).not.toHaveBeenCalled();
    expect(existsSync(service.appIconFilePath(userData))).toBe(false);
  });

  it('keeps the current icon when the host cannot render the image', async () => {
    const service = await freshService();
    const host = fakeHost();
    service.setAppIconHost(host);
    service.setCustomAppIconFromPath(userData, sourceFile('a.png', 'source'));

    expect(service.setCustomAppIconFromPath(userData, sourceFile('b.png', 'bad'))).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(readFileSync(service.appIconFilePath(userData))).toEqual(RENDERED);
    expect(host.applied).toEqual([RENDERED]);
  });

  it('rejects missing paths, directories and non-string input without throwing', async () => {
    const service = await freshService();
    service.setAppIconHost(fakeHost());

    for (const input of [join(root, 'missing.png'), root, '', undefined, null, 42, { path: 'x' }]) {
      expect(service.setCustomAppIconFromPath(userData, input)).toEqual({
        ok: false,
        reason: 'not-found',
      });
    }
    expect(existsSync(service.appIconFilePath(userData))).toBe(false);
  });

  it('reports unsupported-host when no desktop host is registered', async () => {
    const service = await freshService();

    expect(service.setCustomAppIconFromPath(userData, sourceFile('a.png', 'source'))).toEqual({
      ok: false,
      reason: 'unsupported-host',
    });
    expect(existsSync(service.appIconFilePath(userData))).toBe(false);
    expect(service.readAppIconState(userData)).toEqual({ custom: false, preview: null });
  });

  it('解不出的图标文件不算自定义图标', async () => {
    const service = await freshService();
    service.setAppIconHost({ ...fakeHost(), previewDataUrl: () => null });
    mkdirSync(join(userData, 'app-icon'), { recursive: true });
    writeFileSync(service.appIconFilePath(userData), 'garbage');

    expect(service.readAppIconState(userData)).toEqual({ custom: false, preview: null });
  });
});
