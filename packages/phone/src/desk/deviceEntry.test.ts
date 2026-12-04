// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { splashEntryVisible } from './deviceEntry';

const INDEX_HTML = readFileSync(path.resolve(import.meta.dirname, '../../index.html'), 'utf8');

describe('splashEntryVisible', () => {
  const base = { stopped: false, canOpen: true, splash: true };

  it('启动画面显示着且抽屉已建好时给入口', () => {
    expect(splashEntryVisible(base)).toBe(true);
  });

  it('界面已揭开（快照或 live）时不给：交给侧栏', () => {
    expect(splashEntryVisible({ ...base, splash: false })).toBe(false);
  });

  it('抽屉没建好或已判定无法使用时不给', () => {
    expect(splashEntryVisible({ ...base, canOpen: false })).toBe(false);
    expect(splashEntryVisible({ ...base, stopped: true })).toBe(false);
  });
});

describe('index.html', () => {
  it('启动画面里有默认隐藏的切换设备按钮，状态胶囊里没有可点的东西', () => {
    const doc = new DOMParser().parseFromString(INDEX_HTML, 'text/html');
    const button = doc.querySelector<HTMLButtonElement>('#splash #splash-devices');
    expect(button?.hidden).toBe(true);
    expect(doc.querySelectorAll('button')).toHaveLength(1);
    expect(doc.querySelector('#status')?.children).toHaveLength(0);
  });
});
