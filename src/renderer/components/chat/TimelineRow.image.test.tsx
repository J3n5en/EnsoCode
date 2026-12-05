import { REMOTE_LOCAL_IMAGE_PREFIX_KEY } from '@shared/localImage';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildTimeline, foldTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { ReadImagePreview, TimelineRow } from './TimelineRow';

const settings = vi.hoisted(() => ({ compactReadOnlyTools: false, expandLiveEdits: false }));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select(settings),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('./Markdown', () => ({ Markdown: () => null }));
vi.mock('./EditDiff', () => ({ EditDiff: () => null }));
vi.mock('./ReadFileView', () => ({ ReadFileView: () => null }));

describe('ReadImagePreview', () => {
  it.each(['ImageGen', 'codemode'])('%s 的生成图片默认可见且不被已完成过程折叠隐藏', (name) => {
    const images = ['/tmp/generated.png', 'C:\\scratch\\图 #1.webp'];
    const timeline = buildTimeline(
      [
        { role: 'assistant', content: [{ type: 'toolCall', id: 'gen', name, arguments: {} }] },
        {
          role: 'toolResult',
          toolCallId: 'gen',
          toolName: name,
          content: [{ type: 'text', text: 'result' }],
          generatedImages: images,
        },
      ],
      false
    );
    const item = timeline[0];
    expect(item).toMatchObject({ kind: 'tool', generatedImages: images });
    const bash = (key: string): TimelineItem =>
      ({
        kind: 'tool',
        key,
        name: 'bash',
        summary: key,
        output: null,
        state: 'ok',
        edits: null,
        writeContent: null,
        todos: null,
        durationMs: null,
        agentMeta: null,
      }) as TimelineItem;
    const rows = [
      {
        kind: 'thinking' as const,
        key: 'think',
        text: 'thinking',
        streaming: false,
        durationMs: null,
      },
      bash('a'),
      bash('b'),
      item,
    ];
    const folded = foldTimeline(rows, false, new Set(), {
      collapseCompletedActivity: true,
    });
    expect(folded.some((row) => row.kind === 'tool-group')).toBe(true);
    expect(folded).toContain(item);
    const html = renderToStaticMarkup(createElement(TimelineRow, { item }));
    expect(html).toContain('src="local-image://posix/tmp/generated.png"');
    expect(html).toContain('src="local-image://c/scratch/');
    expect(html).not.toContain('data-slot="tool-details"');
  });

  it('按原文件渲染图片，并限制在卡片内的最大高度', () => {
    const html = renderToStaticMarkup(
      createElement(ReadImagePreview, {
        path: '/tmp/anim.svg',
        fallback: createElement('pre', null, 'code'),
      })
    );
    expect(html).toContain('data-slot="read-image"');
    expect(html).toContain('src="local-image://posix/tmp/anim.svg"');
    expect(html).toContain('max-h-80');
    expect(html).toContain('max-w-full');
    expect(html).toContain('object-contain');
    expect(html).not.toContain('code');
  });
});

const imageRead = (state: 'running' | 'ok'): Extract<TimelineItem, { kind: 'tool' }> => ({
  kind: 'tool',
  key: 'tool-img',
  name: 'read',
  summary: 'shot.png',
  output: 'Read image file [image/png]',
  state,
  edits: null,
  writeContent: null,
  todos: null,
  agentMeta: null,
  durationMs: null,
  imagePath: '/tmp/shot.png',
});

describe('运行中的图片 read', () => {
  it('开启「运行中自动展开文件改动」时展开预览，结束后和关闭开关时不展开', () => {
    settings.expandLiveEdits = true;
    const live = renderToStaticMarkup(createElement(TimelineRow, { item: imageRead('running') }));
    expect(live).toContain('data-slot="read-image"');

    const finished = renderToStaticMarkup(createElement(TimelineRow, { item: imageRead('ok') }));
    expect(finished).not.toContain('data-slot="read-image"');

    settings.expandLiveEdits = false;
    const held = renderToStaticMarkup(createElement(TimelineRow, { item: imageRead('running') }));
    expect(held).not.toContain('data-slot="read-image"');
  });
});

/** MCP 截图工具的结果：文字说明 + 图片字节，和 pi 归一化后的真实形状一致 */
const screenshotTool = (state: 'running' | 'ok'): Extract<TimelineItem, { kind: 'tool' }> => ({
  kind: 'tool',
  key: 'tool-shot',
  name: 'chrome_devtools.take_screenshot',
  summary: 'take_screenshot',
  output: "Took a screenshot of the current page's viewport.",
  state,
  edits: null,
  writeContent: null,
  todos: null,
  agentMeta: null,
  durationMs: null,
  image: { data: 'iVBORw0KGgo=', mimeType: 'image/png' },
});

describe('工具结果里的图片', () => {
  it('普通会话里截图工具的结果默认展开显示截图', () => {
    const html = renderToStaticMarkup(createElement(TimelineRow, { item: screenshotTool('ok') }));
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(html).not.toContain('data-slot="tool-image-missing"');
  });

  it('codemode 脚本 image() 输出的图和沙箱输出一起显示，不是展开了却没有图', () => {
    const item = { ...screenshotTool('ok'), key: 'tool-code', name: 'codemode', output: 'done' };
    const html = renderToStaticMarkup(createElement(TimelineRow, { item }));
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  });

  it('结果里的图无法显示（非白名单格式）时写明「图片无法显示」', () => {
    const item = { ...screenshotTool('ok'), image: { data: 'Qk0=', mimeType: 'image/bmp' } };
    const html = renderToStaticMarkup(createElement(TimelineRow, { item }));
    expect(html).toContain('data-slot="tool-image-missing"');
    expect(html).not.toContain('data:image/bmp');
  });

  it('外置 imageUrl 在桌面端用 local-image:// 渲染，在远程 Web 端路由到 /desk/li/', () => {
    const url = `local-image://chat-image/${'a'.repeat(64)}.png`;
    const toolItem = { ...screenshotTool('ok'), image: { imageUrl: url, mimeType: 'image/png' } };
    const userItem: TimelineItem = {
      kind: 'user',
      key: '0',
      text: 'look',
      images: [
        { imageUrl: url, mimeType: 'image/png' },
        { data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      ],
    };

    const desktopToolHtml = renderToStaticMarkup(createElement(TimelineRow, { item: toolItem }));
    expect(desktopToolHtml).toContain(`src="${url}"`);

    const desktopUserHtml = renderToStaticMarkup(createElement(TimelineRow, { item: userItem }));
    expect(desktopUserHtml).toContain(`src="${url}"`);
    expect(desktopUserHtml).toContain('src="data:image/png;base64,iVBORw0KGgo="');

    const remoteGlobal = globalThis as Record<string, unknown>;
    remoteGlobal[REMOTE_LOCAL_IMAGE_PREFIX_KEY] = '/desk/li/p1/';
    try {
      const expectedRemote = `/desk/li/p1/${encodeURIComponent(url)}`;
      const remoteToolHtml = renderToStaticMarkup(createElement(TimelineRow, { item: toolItem }));
      expect(remoteToolHtml).toContain(`src="${expectedRemote}"`);
      const remoteUserHtml = renderToStaticMarkup(createElement(TimelineRow, { item: userItem }));
      expect(remoteUserHtml).toContain(`src="${expectedRemote}"`);
    } finally {
      delete remoteGlobal[REMOTE_LOCAL_IMAGE_PREFIX_KEY];
    }
  });
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[REMOTE_LOCAL_IMAGE_PREFIX_KEY];
});
