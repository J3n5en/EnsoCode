import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatImageUrl } from '@shared/localImage';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userDataDir: '',
  handler: null as ((request: { url: string; headers: Headers }) => Promise<Response>) | null,
}));

vi.mock('electron', () => ({
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(
      (_scheme: string, fn: (req: { url: string; headers: Headers }) => Promise<Response>) => {
        state.handler = fn;
      }
    ),
  },
}));

vi.mock('@platform', () => ({
  app: { getPath: () => state.userDataDir },
  net: { fetch: vi.fn() },
}));

import { registerLocalImageProtocolHandler } from './localImageScheme';

describe('localImageScheme', () => {
  afterEach(() => {
    state.handler = null;
    if (state.userDataDir) {
      rmSync(state.userDataDir, { recursive: true, force: true });
      state.userDataDir = '';
    }
  });

  it('wires local-image://chat-image/ to userData/cache/chat-images/ and blocks traversal', async () => {
    state.userDataDir = mkdtempSync(join(tmpdir(), 'enso-scheme-test-'));
    const cacheDir = join(state.userDataDir, 'cache', 'chat-images');
    mkdirSync(cacheDir, { recursive: true });
    const filename = `${'e'.repeat(64)}.png`;
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    writeFileSync(join(cacheDir, filename), png);

    registerLocalImageProtocolHandler();
    expect(state.handler).not.toBeNull();

    const ok = await state.handler!({ url: chatImageUrl(filename), headers: new Headers() });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(png);

    const blocked = await state.handler!({
      url: 'local-image://chat-image/%2e%2e%2fsettings.json',
      headers: new Headers(),
    });
    expect(blocked.status).toBe(403);
  });
});
