import { readFileSync } from 'node:fs';
import { writeArtifactParamValues } from '@shared/artifactParams';
import { ARTIFACT_SOURCE_ATTR } from '@shared/artifactSource';
import { describe, expect, it } from 'vitest';
import { ARTIFACT_HTML_CSP, artifactThemeTokens, buildArtifactHtmlDocument } from './artifactHtml';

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
  });

  it('外层沙箱壳同步 colorScheme 与透明背景，避免深色模式 iframe 被 Chromium 刷成不透明白底', () => {
    const shell = readFileSync(new URL('../../public/artifact-html.html', import.meta.url), 'utf8');
    expect(shell).toContain('document.documentElement.style.colorScheme = next');
    expect(shell).toContain('inner.style.colorScheme = next');
    expect(shell).toContain("new URLSearchParams(location.search).get('theme')");
    expect(shell).toContain('background: transparent;');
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
    const shell = readFileSync(new URL('../../public/artifact-html.html', import.meta.url), 'utf8');
    expect(shell).toContain('event.origin');
    const doc = buildArtifactHtmlDocument({ code: '<p>hi</p>', theme: 'dark' });
    expect(doc).toContain('event.source!==window.parent');
  });
});
