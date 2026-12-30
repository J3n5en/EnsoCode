// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { writeArtifactParamValues } from '@shared/artifactParams';
import { ARTIFACT_SOURCE_ATTR } from '@shared/artifactSource';
import { describe, expect, it, vi } from 'vitest';
import { vizExportRuntime } from '../chat/htmlViz';
import {
  ARTIFACT_HTML_CSP,
  artifactImageExportFileName,
  artifactSaveImageMessage,
  artifactThemeTokens,
  buildArtifactHtmlDocument,
  exportArtifactHtmlImage,
  parseArtifactImageReply,
} from './artifactHtml';

describe('artifactHtml offline sandbox document', () => {
  it('注入严格离线 CSP、完整语义/图表色阶、data-enso-src 与初始 data-enso-params CSS 变量', () => {
    const code = `<!doctype html><html><head><title>Demo</title></head><body>
<script type="application/json" data-enso-params>{"accent":{"type":"color","label":"Accent","value":"#10b981"}}</script>
<div class="grid grid-cols-2 gap-4"><button id="run">Run</button></div>
</body></html>`;
    const doc = buildArtifactHtmlDocument({ code, theme: 'dark', inline: true });
    expect(doc).toContain(ARTIFACT_HTML_CSP);
    expect(doc).toContain('--chart-6:');
    expect(doc).toContain('--param-accent:#10b981;');
    expect(doc).toContain(`${ARTIFACT_SOURCE_ATTR}=`);
    expect(doc).toContain('themechange');
    expect(doc).not.toContain('gstatic.com');
    expect(artifactThemeTokens('light')['--background']).not.toBe(
      artifactThemeTokens('dark')['--background']
    );
    expect(doc).toContain('color-scheme:dark;');
    expect(doc).toContain('root.style.colorScheme=scheme;');
    expect(doc).toContain('"requestType":"enso-artifact-save-image"');
    expect(doc).toContain('"replyType":"enso-artifact-image"');
  });

  it('外层沙箱壳同步 colorScheme 与透明背景，避免深色模式 iframe 被 Chromium 刷成不透明白底', () => {
    const shell = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../public/artifact-html.html'),
      'utf8'
    );
    expect(shell).toContain('document.documentElement.style.colorScheme = next');
    expect(shell).toContain('inner.style.colorScheme = next');
    expect(shell).toContain("new URLSearchParams(location.search).get('theme')");
    expect(shell).toContain('background: transparent;');
    expect(shell).toContain("'enso-artifact-save-image'");
    expect(shell).toContain("'enso-artifact-image'");
    expect(shell).toContain('pendingExport');
  });
});

describe('artifactHtml PNG / SVG 导出协议与编排', () => {
  it('artifactImageExportFileName 生成安全导出文件名', () => {
    expect(artifactImageExportFileName('dashboard.html', 'png')).toBe('dashboard.png');
    expect(artifactImageExportFileName('reports/q4-metrics.htm', 'svg')).toBe('q4-metrics.svg');
    expect(artifactImageExportFileName('dir/a:b*c?.html', 'png')).toBe('a-b-c-.png');
    expect(artifactImageExportFileName('...html', 'svg')).toBe('artifact.svg');
    expect(artifactImageExportFileName('', 'png')).toBe('artifact.png');
  });

  it('parseArtifactImageReply 校验类型、尺寸与数据前缀，并隔离 html-viz 回包', () => {
    expect(artifactSaveImageMessage(4, 'svg')).toEqual({
      type: 'enso-artifact-save-image',
      id: 4,
      format: 'svg',
    });
    const png = {
      type: 'enso-artifact-image',
      id: 1,
      kind: 'png',
      dataUrl: 'data:image/png;base64,AA==',
      width: 640,
      height: 480,
    };
    expect(parseArtifactImageReply(png)).toEqual(png);
    expect(parseArtifactImageReply({ ...png, type: 'enso-viz-image' })).toBeNull();
    expect(parseArtifactImageReply({ ...png, dataUrl: 'javascript:alert(1)' })).toBeNull();
    expect(parseArtifactImageReply({ ...png, width: 0 })).toBeNull();
    expect(
      parseArtifactImageReply({
        type: 'enso-artifact-image',
        id: 2,
        kind: 'svg',
        svg: '<svg xmlns="http://www.w3.org/2000/svg"/>',
        reason: 'requested',
      })
    ).toEqual({
      type: 'enso-artifact-image',
      id: 2,
      kind: 'svg',
      svg: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      reason: 'requested',
    });
  });

  it('exportArtifactHtmlImage 支持导出 PNG、显式导出清洗后 SVG 与 PNG 失败降级 SVG', async () => {
    const download = vi.fn();

    const pngRes = await exportArtifactHtmlImage({
      format: 'png',
      relPath: 'charts/kpi.html',
      request: async (id, format) => {
        expect(format).toBe('png');
        return {
          type: 'enso-artifact-image',
          id,
          kind: 'png',
          dataUrl: 'data:image/png;base64,AAAA',
          width: 400,
          height: 300,
        };
      },
      download,
    });
    expect(pngRes).toEqual({ kind: 'png' });
    expect(download).toHaveBeenLastCalledWith('data:image/png;base64,AAAA', 'kpi.png');

    const dirtySvg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" onload="alert(1)">' +
      '<script>alert(1)</script><rect width="100" height="100" fill="#18181c"/></svg>';
    const svgRes = await exportArtifactHtmlImage({
      format: 'svg',
      relPath: 'charts/kpi.html',
      request: async (id, format) => {
        expect(format).toBe('svg');
        return {
          type: 'enso-artifact-image',
          id,
          kind: 'svg',
          svg: dirtySvg,
          reason: 'requested',
        };
      },
      download,
    });
    expect(svgRes).toEqual({ kind: 'svg', fallback: false, reason: 'requested' });
    const [svgBlob, svgName] = download.mock.calls.at(-1) as [Blob, string];
    expect(svgName).toBe('kpi.svg');
    expect(svgBlob).toBeInstanceOf(Blob);
    const svgText = await svgBlob.text();
    expect(svgText).not.toContain('<script');
    expect(svgText).not.toContain('onload');
    expect(svgText).toContain('<rect');

    const fallbackRes = await exportArtifactHtmlImage({
      format: 'png',
      relPath: 'charts/big.html',
      request: async (id) => ({
        type: 'enso-artifact-image',
        id,
        kind: 'svg',
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
        reason: 'too-large',
      }),
      download,
    });
    expect(fallbackRes).toEqual({ kind: 'svg', fallback: true, reason: 'too-large' });
    expect(download.mock.calls.at(-1)?.[1]).toBe('big.svg');
  });

  it('请求 SVG 时拒绝伪造的 PNG 回包，畸形 SVG 或请求超时均收口为 failed', async () => {
    const download = vi.fn();
    expect(
      await exportArtifactHtmlImage({
        format: 'svg',
        relPath: 'demo.html',
        request: async (id) => ({
          type: 'enso-artifact-image',
          id,
          kind: 'png',
          dataUrl: 'data:image/png;base64,AAAA',
          width: 100,
          height: 100,
        }),
        download,
      })
    ).toEqual({ kind: 'failed' });

    expect(
      await exportArtifactHtmlImage({
        format: 'svg',
        relPath: 'demo.html',
        request: async (id) => ({
          type: 'enso-artifact-image',
          id,
          kind: 'svg',
          svg: '<svg><unclosed>',
          reason: 'requested',
        }),
        download,
      })
    ).toEqual({ kind: 'failed' });

    expect(
      await exportArtifactHtmlImage({
        format: 'png',
        relPath: 'demo.html',
        request: async () => {
          throw new Error('export-timeout');
        },
        download,
      })
    ).toEqual({ kind: 'failed' });
    expect(download).not.toHaveBeenCalled();
  });

  it('内层导出运行时在 format=svg 下直接返回自包含 SVG、取 --background 底色并过滤内部标记与选框', () => {
    const posted: unknown[] = [];
    const messageListeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
    const parent = { postMessage: (msg: unknown) => posted.push(msg) };

    const doc = new DOMParser().parseFromString(
      '<!doctype html><html><body>' +
        `<div ${ARTIFACT_SOURCE_ATTR}="12" data-enso-pick-hover="1">Hello</div>` +
        '<div id="__enso_marquee_box"></div>' +
        '</body></html>',
      'text/html'
    );
    const body = doc.body;
    body.getBoundingClientRect = () =>
      ({
        width: 320,
        height: 200,
        top: 0,
        left: 0,
        right: 320,
        bottom: 200,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    const imageCtor = vi.fn();
    const context = createContext({
      parent,
      document: doc,
      XMLSerializer,
      Image: imageCtor,
      getComputedStyle: (el: Element) => ({
        backgroundColor: 'rgba(0, 0, 0, 0)',
        marginTop: '0px',
        marginBottom: '0px',
        getPropertyValue: (name: string) => {
          if (el === doc.documentElement && name === '--background') return '#18181c';
          if (name === 'color') return 'rgb(236, 236, 241)';
          return '';
        },
      }),
      addEventListener: (type: string, fn: (event: { source: unknown; data: unknown }) => void) => {
        if (type === 'message') messageListeners.push(fn);
      },
    });

    runInContext(
      vizExportRuntime({
        requestType: 'enso-artifact-save-image',
        replyType: 'enso-artifact-image',
        bgVar: '--background',
      }),
      context
    );

    expect(messageListeners).toHaveLength(1);
    for (const listener of messageListeners) {
      listener({
        source: parent,
        data: artifactSaveImageMessage(9, 'svg'),
      });
    }

    expect(imageCtor).not.toHaveBeenCalled();
    expect(posted).toHaveLength(1);
    const reply = parseArtifactImageReply(posted[0]);
    expect(reply).toMatchObject({
      type: 'enso-artifact-image',
      id: 9,
      kind: 'svg',
      reason: 'requested',
    });
    if (reply?.kind === 'svg') {
      expect(reply.svg).toContain('fill="#18181c"');
      expect(reply.svg).toContain('Hello');
      expect(reply.svg).not.toContain('__enso_marquee_box');
      expect(reply.svg).not.toContain(ARTIFACT_SOURCE_ATTR);
      expect(reply.svg).not.toContain('data-enso-pick-hover');
    }
  });

  it('参数值含 </style> 与 JS 替换特殊符号 $ 时不破坏样式块或重复文档', () => {
    const base = `<!doctype html><html><head><title>Safe</title></head><body>
<script type="application/json" data-enso-params>${JSON.stringify({
      note: {
        type: 'text',
        label: 'Note',
        value: 'init',
      },
    })}</script>
<p>UniqueBodyMarker</p>
</body></html>`;
    const code = writeArtifactParamValues(base, {
      note: "x}</style><script>alert(1)</script>$'$$",
    });
    const doc = buildArtifactHtmlDocument({ code, theme: 'light' });
    const head = doc.slice(0, doc.indexOf('</head>'));
    expect(head).not.toContain('<script>alert(1)');
    expect(head).toContain('--param-note:');
    expect(doc.match(/UniqueBodyMarker/g)).toHaveLength(1);
  });

  it('沙箱壳与内层桥接校验 postMessage origin/source', () => {
    const shell = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../public/artifact-html.html'),
      'utf8'
    );
    expect(shell).toContain('event.origin');
    const doc = buildArtifactHtmlDocument({ code: '<p>hi</p>', theme: 'dark' });
    expect(doc).toContain('event.source!==window.parent');
  });
});
