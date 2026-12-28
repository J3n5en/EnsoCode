// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const INDEX_HTML = readFileSync(path.resolve(import.meta.dirname, '../../index.html'), 'utf8');

describe('index.html 启动画面与界面分层', () => {
  let iframe: HTMLIFrameElement;

  beforeEach(() => {
    document.documentElement.innerHTML = INDEX_HTML.replace(
      /<script\b[^>]*>[\s\S]*?<\/script>/g,
      ''
    );
    // 冷启动有缓存构建时 main.ts 先 mount('main') 再等快照、最后才 revealFrames：期间启动画面还显示着
    iframe = document.createElement('iframe');
    iframe.className = 'main';
    document.getElementById('frames')?.appendChild(iframe);
  });

  it('启动画面（「正在连接中继…」）显示时，界面里的「正在读取历史…」不透出来叠字', () => {
    expect(getComputedStyle(document.getElementById('splash') as HTMLElement).display).toBe('flex');
    expect(getComputedStyle(iframe).visibility).toBe('hidden');
  });

  it('揭开界面（revealFrames）后照常显示', () => {
    (document.getElementById('splash') as HTMLElement).style.display = 'none';
    (document.getElementById('frames') as HTMLElement).style.visibility = 'visible';
    expect(getComputedStyle(iframe).visibility).toBe('visible');
  });

  it('支持原生 --enso-inset-* / --enso-ime-bottom 与全屏沉浸样式，且兼容远程控屏安全区几何差', () => {
    expect(INDEX_HTML).toContain('--enso-inset-top');
    expect(INDEX_HTML).toContain('--enso-ime-bottom');
    expect(INDEX_HTML).toContain('html.enso-immersive #frames');
    expect(INDEX_HTML).toContain('html.enso-immersive #frames:has(> iframe.enso-edge-to-edge)');
    expect(INDEX_HTML).toContain(
      'html.enso-immersive #frames:has(> iframe.enso-edge-to-edge) > iframe.enso-edge-to-edge'
    );
  });
});
