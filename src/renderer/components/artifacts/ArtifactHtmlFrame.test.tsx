// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArtifactHtmlFrame, type ArtifactHtmlFrameApi } from './ArtifactHtmlFrame';
import { artifactSaveImageMessage } from './artifactHtml';

vi.mock('@/hooks/useColorScheme', () => ({ useColorScheme: () => 'dark' }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ArtifactHtmlFrame 导出握手排队', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('沙箱壳发送 enso-artifact-ready 前触发导出不会丢失，就绪后补发并回传结果', async () => {
    const apiRef: { current: ArtifactHtmlFrameApi | null } = { current: null };
    act(() => {
      root.render(
        createElement(ArtifactHtmlFrame, {
          code: '<p>Dashboard</p>',
          title: 'Dashboard',
          apiRef,
        })
      );
    });

    const frame = host.querySelector('iframe');
    expect(frame).not.toBeNull();
    const posted: unknown[] = [];
    const fakeContentWindow = {
      postMessage: (msg: unknown) => {
        posted.push(msg);
      },
    } as unknown as Window;
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      value: fakeContentWindow,
    });

    // 沙箱壳尚未就绪（enso-artifact-ready 尚未到达）时发起导出
    const pending = apiRef.current?.requestImage(7, 'svg');
    expect(pending).toBeDefined();
    // 不应提前发往 about:blank 造成丢包
    expect(posted).toEqual([]);

    // 沙箱壳就绪后应先下发初始化/主题/拾取模式，再补发排队的导出请求
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeContentWindow,
          origin: window.location.origin,
          data: { type: 'enso-artifact-ready' },
        })
      );
    });

    const types = posted.map((m) => (m as { type?: string }).type);
    expect(types).toContain('enso-artifact-init');
    expect(types).toContain('enso-artifact-save-image');
    expect(types.indexOf('enso-artifact-init')).toBeLessThan(
      types.indexOf('enso-artifact-save-image')
    );
    expect(posted).toContainEqual(artifactSaveImageMessage(7, 'svg'));

    // 收到沙箱回包后 Promise 正常 resolve
    const svgReply = {
      type: 'enso-artifact-image' as const,
      id: 7,
      kind: 'svg' as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      reason: 'requested',
    };
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeContentWindow,
          origin: window.location.origin,
          data: svgReply,
        })
      );
    });

    await expect(pending).resolves.toEqual(svgReply);
  });

  it('已就绪后导出立即投递；内容重载会拒绝旧请求并重置就绪态，新请求继续排队', async () => {
    const apiRef: { current: ArtifactHtmlFrameApi | null } = { current: null };
    act(() => {
      root.render(
        createElement(ArtifactHtmlFrame, {
          code: '<p>v1</p>',
          title: 'Demo',
          apiRef,
        })
      );
    });

    const frame = host.querySelector('iframe');
    expect(frame).not.toBeNull();
    const posted: unknown[] = [];
    const fakeContentWindow = {
      postMessage: (msg: unknown) => {
        posted.push(msg);
      },
    } as unknown as Window;
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      value: fakeContentWindow,
    });

    // 首次就绪
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeContentWindow,
          origin: window.location.origin,
          data: { type: 'enso-artifact-ready' },
        })
      );
    });
    posted.length = 0;

    // 已就绪时立即发送
    const firstPending = apiRef.current?.requestImage(1, 'png');
    expect(posted).toEqual([artifactSaveImageMessage(1, 'png')]);

    // 切换 code 触发重载：旧请求应被拒绝，且就绪态应重置
    act(() => {
      root.render(
        createElement(ArtifactHtmlFrame, {
          code: '<p>v2</p>',
          title: 'Demo',
          apiRef,
        })
      );
    });
    await expect(firstPending).rejects.toThrow('frame-reloaded');

    posted.length = 0;
    const secondPending = apiRef.current?.requestImage(2, 'svg');
    expect(posted).toEqual([]);

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeContentWindow,
          origin: window.location.origin,
          data: { type: 'enso-artifact-ready' },
        })
      );
    });
    expect(posted).toContainEqual(artifactSaveImageMessage(2, 'svg'));

    act(() => {
      root.unmount();
    });
    await expect(secondPending).rejects.toThrow('frame-unmounted');

    // 重新挂载空 root 供 afterEach 清理
    root = createRoot(host);
  });
});
