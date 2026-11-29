import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cursorSdkSessionStoreDir } from './sessionStore';

describe('cursorSdkSessionStoreDir', () => {
  const root = path.join(path.sep, 'data', 'agent');
  const storeRoot = path.join(root, 'cursor-sdk-store');

  it.each(['..', '.', '', '../../etc', 'a/b', 'a\\b', 'parent::cw-1'])(
    'keeps %j as a single directory under the store root',
    (id) => {
      const dir = cursorSdkSessionStoreDir(root, id);
      expect(path.dirname(dir)).toBe(storeRoot);
      expect(['.', '..', '']).not.toContain(path.basename(dir));
    }
  );
});
