import { describe, expect, it } from 'vitest';
import {
  extractArtifactParams,
  formatParamCssValue,
  writeArtifactParamValues,
} from './artifactParams';
import {
  ARTIFACT_SOURCE_ATTR,
  injectArtifactSourceOffsets,
  reconcileHtmlElementOffset,
  scanHtmlStartTags,
} from './artifactSource';
import {
  classifyArtifactKind,
  extractEmbedTargetPath,
  formatArtifactProceedMessage,
  formatArtifactReviewMessage,
  isArtifactSessionIdSafe,
  normalizeArtifactRelPath,
  parseArtifactSelection,
  parseArtifactUserMessage,
  parseUrlArtifactJson,
} from './artifacts';

describe('shared/artifacts', () => {
  it('拒绝非法路径穿越、绝对路径和内部元数据目录', () => {
    expect(normalizeArtifactRelPath('report.md')).toBe('report.md');
    expect(normalizeArtifactRelPath('charts\\overview.html')).toBe('charts/overview.html');
    expect(normalizeArtifactRelPath('../escape.md')).toBeNull();
    expect(normalizeArtifactRelPath('/etc/passwd')).toBeNull();
    expect(normalizeArtifactRelPath('C:\\windows\\a.md')).toBeNull();
    expect(normalizeArtifactRelPath('.enso-artifacts/meta.json')).toBeNull();
    expect(normalizeArtifactRelPath('a/\0b.md')).toBeNull();
    expect(isArtifactSessionIdSafe('conv-123_abc')).toBe(true);
    expect(isArtifactSessionIdSafe('../evil')).toBe(false);
    expect(isArtifactSessionIdSafe('a/b')).toBe(false);
  });

  it('按扩展名准确分类所有产物类型', () => {
    expect(classifyArtifactKind('plan.md')).toBe('markdown');
    expect(classifyArtifactKind('dashboard.html')).toBe('html');
    expect(classifyArtifactKind('shot.png')).toBe('image');
    expect(classifyArtifactKind('diagram.svg')).toBe('image');
    expect(classifyArtifactKind('paper.pdf')).toBe('pdf');
    expect(classifyArtifactKind('PR 1188.url.json')).toBe('url');
    expect(classifyArtifactKind('demo.mp4')).toBe('video');
    expect(classifyArtifactKind('clip.wav')).toBe('audio');
    expect(classifyArtifactKind('schema.ts')).toBe('code');
  });

  it('URL artifact 仅允许 http/https 协议', () => {
    expect(
      parseUrlArtifactJson(
        JSON.stringify({ url: 'https://github.com/J3n5en/EnsoCode/pull/1188', title: 'PR #1188' })
      )
    ).toEqual({ url: 'https://github.com/J3n5en/EnsoCode/pull/1188', title: 'PR #1188' });
    expect(
      parseUrlArtifactJson(JSON.stringify({ url: 'javascript:alert(1)', title: 'bad' }))
    ).toBeNull();
    expect(
      parseUrlArtifactJson(JSON.stringify({ url: 'file:///etc/passwd', title: 'bad' }))
    ).toBeNull();
  });

  it('审阅评论线程与批准消息可无损格式化并反解析', () => {
    const review = formatArtifactReviewMessage({
      relPath: 'report.md',
      title: '调研报告',
      approvalStatus: 'changes_requested',
      note: '整体不错，改两处',
      threads: [
        {
          id: 'thr_1',
          relPath: 'report.md',
          status: 'waiting',
          version: 1,
          selection: { kind: 'text', startLine: 12, endLine: 14, quote: 'latency: 0.4s' },
          replies: [{ id: 'r1', author: 'user', body: '数据单位改成 ms', createdAt: 1 }],
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'thr_2',
          relPath: 'report.md',
          status: 'waiting',
          version: 1,
          selection: {
            kind: 'html_element',
            sourceLine: 42,
            sourceOffset: 880,
            selector: '#cta-btn',
            tagName: 'button',
            quote: 'Run',
          },
          replies: [{ id: 'r2', author: 'user', body: '按钮颜色偏暗', createdAt: 2 }],
          createdAt: 2,
          updatedAt: 2,
        },
      ],
    });
    expect(parseArtifactUserMessage(review)).toEqual({
      kind: 'review',
      relPath: 'report.md',
      title: '调研报告',
      approvalStatus: 'changes_requested',
      note: '整体不错，改两处',
      comments: [
        {
          threadId: 'thr_1',
          locator: 'Lines 12-14',
          quote: 'latency: 0.4s',
          body: '数据单位改成 ms',
        },
        {
          threadId: 'thr_2',
          locator: 'Element <button> (line 42)',
          quote: 'Run',
          body: '按钮颜色偏暗',
        },
      ],
    });

    const proceed = formatArtifactProceedMessage({ relPath: 'design.md', title: '架构方案' });
    expect(parseArtifactUserMessage(proceed)).toEqual({
      kind: 'proceed',
      relPath: 'design.md',
      title: '架构方案',
      note: 'Approved artifact — please proceed.',
    });
  });

  it('HTML 源码偏移注入跳过 script/style 并在改版后可重定位或判缺失', () => {
    const html = `<html><head><style>.a{}</style><script>const s = "<div>not-tag</div>";</script></head><body>\n<main>\n  <button id="go">Launch</button>\n</main></body></html>`;
    const tags = scanHtmlStartTags(html);
    const btn = tags.find((t) => t.name === 'button');
    expect(btn).toBeDefined();
    expect(btn?.line).toBe(3);
    const injected = injectArtifactSourceOffsets(html);
    expect(injected).toContain(`<button ${ARTIFACT_SOURCE_ATTR}="${btn?.start}" id="go">`);
    expect(injected).toContain('const s = "<div>not-tag</div>";');

    const moved = `\n\n${html}`;
    expect(
      reconcileHtmlElementOffset(moved, {
        tagName: 'button',
        sourceOffset: btn?.start,
        quote: 'Launch',
      })
    ).toMatchObject({ found: true, sourceLine: 5 });
    expect(
      reconcileHtmlElementOffset('<body><p>other</p></body>', {
        tagName: 'button',
        sourceOffset: btn?.start,
        quote: 'Launch',
      })
    ).toEqual({ found: false });
  });

  it('HTML data-enso-params 解析并安全写回参数值', () => {
    const html = [
      '<!doctype html><html><body>',
      '<script type="application/json" data-enso-params>',
      JSON.stringify({
        accent: { type: 'color', label: '主题色', value: '#5b4bd5' },
        gap: { type: 'number', label: '间距', value: 16, min: 4, max: 48, step: 2, unit: 'px' },
        dense: { type: 'boolean', label: '紧凑模式', value: false },
        layout: { type: 'choice', label: '布局', value: 'grid', options: ['grid', 'list'] },
      }),
      '</script>',
      '<div class="card">Hello</div>',
      '</body></html>',
    ].join('\n');
    const params = extractArtifactParams(html);
    expect(params).toHaveLength(4);
    expect(formatParamCssValue(params[1], 24)).toBe('24px');

    const updated = writeArtifactParamValues(html, {
      accent: '#10b981',
      gap: 24,
      dense: true,
      layout: 'list',
    });
    const reparsed = extractArtifactParams(updated);
    expect(reparsed.map((p) => p.value)).toEqual(['#10b981', 24, true, 'list']);
  });

  it('writeArtifactParamValues 兼容大写 </SCRIPT> 并转义 < 避免脚本标签/注释逃逸', () => {
    const html = [
      '<script type="application/json" data-enso-params>',
      '{"label":{"type":"text","label":"Label","value":"init"}}',
      '</SCRIPT><p>tail</p>',
    ].join('\n');
    const updated = writeArtifactParamValues(html, {
      label: '</script><!--<img src=x>',
    });
    expect(updated).toContain('</SCRIPT><p>tail</p>');
    expect(updated).not.toContain('</script><!--');
    expect(extractArtifactParams(updated)[0]?.value).toBe('</script><!--<img src=x>');
  });

  it('支持解析相对路径与 file:/// 的内嵌产物路径及选区校验', () => {
    expect(extractEmbedTargetPath('dashboard.html')).toBe('dashboard.html');
    expect(extractEmbedTargetPath('file:///Users/a/agent/artifacts/conv-1/charts/perf.html')).toBe(
      'charts/perf.html'
    );
    expect(extractEmbedTargetPath('../escape.html')).toBeNull();
    expect(
      parseArtifactSelection({ kind: 'image', x: -0.2, y: 0.5, width: 1.5, height: 0.25 })
    ).toEqual({ kind: 'image', x: 0, y: 0.5, width: 1, height: 0.25 });
    expect(parseArtifactSelection({ kind: 'unknown' })).toBeNull();
  });
});
