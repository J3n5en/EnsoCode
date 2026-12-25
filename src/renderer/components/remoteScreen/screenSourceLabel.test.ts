import type { RemoteScreenDisplay } from '@shared/computer/remoteScreen';
import { translate } from '@shared/i18n';
import { describe, expect, it } from 'vitest';
import type { TFunction } from '@/i18n';
import { screenSourceLabel } from './screenSourceLabel';

const zh: TFunction = (key, params) => translate('zh', key, params);
const en: TFunction = (key, params) => translate('en', key, params);
const display = (name: string, primary: boolean): RemoteScreenDisplay => ({
  kind: 'display',
  id: 'display:1',
  name,
  width: 1470,
  height: 956,
  x: 0,
  y: 0,
  scaleFactor: 2,
  primary,
});

describe('screenSourceLabel', () => {
  it('translates host display names', () => {
    expect(screenSourceLabel(display('Display 1 (Primary)', true), zh)).toBe('显示器 1（主屏）');
    expect(screenSourceLabel(display('Display 12', false), zh)).toBe('显示器 12');
    expect(screenSourceLabel(display('Display 1 (Primary)', true), en)).toBe('Display 1 (Primary)');
  });

  it('keeps real display names and window titles', () => {
    expect(screenSourceLabel(display('Studio Display', false), zh)).toBe('Studio Display');
    const { width, height, x, y } = display('', false);
    const win = { kind: 'window', id: 'w', app: 'X', name: 'Display 1', primary: false } as const;
    expect(screenSourceLabel({ ...win, width, height, x, y }, zh)).toBe('Display 1');
  });
});
