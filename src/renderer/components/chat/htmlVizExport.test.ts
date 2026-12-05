// @vitest-environment jsdom
import { parseHTML } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';
import type { VizImageReply } from './htmlViz';
import {
  exportVizImage,
  htmlVizExportFileName,
  sanitizeVizSvg,
  vizBlockOrdinal,
} from './htmlVizExport';

describe('htmlVizExportFileName', () => {
  it('带块序号与时间戳，扩展名跟着格式走', () => {
    const now = new Date(2026, 11, 4, 14, 5, 30);
    expect(htmlVizExportFileName('png', 1, now)).toBe('html-viz-01-20261204-140530.png');
    expect(htmlVizExportFileName('svg', 12, now)).toBe('html-viz-12-20261204-140530.svg');
  });

  it('序号缺省/非法时回落到 01，不产生空序号', () => {
    const now = new Date(2026, 0, 2, 3, 4, 5);
    expect(htmlVizExportFileName('png', 0, now)).toBe('html-viz-01-20260102-030405.png');
    expect(htmlVizExportFileName('png', Number.NaN, now)).toBe('html-viz-01-20260102-030405.png');
    expect(htmlVizExportFileName('png', 3.7, now)).toBe('html-viz-03-20260102-030405.png');
  });
});

describe('vizBlockOrdinal', () => {
  const { document } = parseHTML(
    '<!doctype html><html><body><div data-enso="html-viz" id="a"></div><p id="x"></p><div data-enso="html-viz" id="b"><span id="inner"></span></div></body></html>'
  );
  const get = (id: string) => document.getElementById(id);

  it('按文档顺序取 1 起的块序号', () => {
    expect(vizBlockOrdinal(get('a'))).toBe(1);
    expect(vizBlockOrdinal(get('b'))).toBe(2);
  });

  it('传块内节点时回溯到所属块；查不到按第一块算', () => {
    expect(vizBlockOrdinal(get('inner'))).toBe(2);
    expect(vizBlockOrdinal(get('x'))).toBe(1);
    expect(vizBlockOrdinal(null)).toBe(1);
  });
});

describe('exportVizImage', () => {
  const pngReply = (id: number): VizImageReply => ({
    type: 'enso-viz-image',
    id,
    kind: 'png',
    dataUrl: 'data:image/png;base64,AAAA',
    width: 800,
    height: 400,
  });
  const now = () => new Date(2026, 11, 4, 14, 5, 30);

  it('PNG 成功：下载 dataURL，文件名带块序号', async () => {
    const download = vi.fn();
    const request = vi.fn(async (id: number) => pngReply(id));
    const result = await exportVizImage({ request, ordinal: 3, download, now });
    expect(result).toEqual({ kind: 'png' });
    expect(download).toHaveBeenCalledWith(
      'data:image/png;base64,AAAA',
      'html-viz-03-20261204-140530.png'
    );
  });

  it('每次导出都有自己的请求 id，回包才能对上号', async () => {
    const ids: number[] = [];
    const request = async (id: number) => {
      ids.push(id);
      return pngReply(id);
    };
    await exportVizImage({ request, ordinal: 1, download: vi.fn(), now });
    await exportVizImage({ request, ordinal: 1, download: vi.fn(), now });
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0] + 1);
  });

  it('降级 SVG：按文件内容下载成 .svg，并回报原因', async () => {
    const download = vi.fn();
    const request = async (id: number): Promise<VizImageReply> => ({
      type: 'enso-viz-image',
      id,
      kind: 'svg',
      svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      reason: 'blank',
    });
    const result = await exportVizImage({ request, ordinal: 2, download, now });
    expect(result).toEqual({ kind: 'svg', reason: 'blank' });
    const [blob, name] = download.mock.calls[0];
    expect(name).toBe('html-viz-02-20261204-140530.svg');
    // downloadFile 把字符串当 URL，这里必须是 Blob 才写的是文件内容
    expect(blob).toBeInstanceOf(Blob);
    // 落盘前经宿主侧清洗重序列化，空元素折叠是合法的 XML 规范化
    const text = await (blob as Blob).text();
    expect(new DOMParser().parseFromString(text, 'image/svg+xml').documentElement.localName).toBe(
      'svg'
    );
  });

  it('内层报失败：不下载，交由调用方提示', async () => {
    const download = vi.fn();
    const request = async (id: number): Promise<VizImageReply> => ({
      type: 'enso-viz-image',
      id,
      kind: 'failed',
      reason: 'hidden',
    });
    expect(await exportVizImage({ request, ordinal: 1, download, now })).toEqual({
      kind: 'failed',
    });
    expect(download).not.toHaveBeenCalled();
  });

  it('请求超时/通道断了也收成 failed，不抛给调用方', async () => {
    const download = vi.fn();
    const request = async () => {
      throw new Error('export-timeout');
    };
    expect(await exportVizImage({ request, ordinal: 1, download, now })).toEqual({
      kind: 'failed',
    });
    expect(download).not.toHaveBeenCalled();
  });

  it('下载本身抛错（沙箱/权限）也算 failed', async () => {
    const download = () => {
      throw new Error('blocked');
    };
    expect(
      await exportVizImage({ request: async (id) => pngReply(id), ordinal: 1, download, now })
    ).toEqual({ kind: 'failed' });
  });

  it('伪造/合法的 SVG 回包都不能带脚本落地：落盘前已清洗', async () => {
    const download = vi.fn();
    const request = async (id: number): Promise<VizImageReply> => ({
      type: 'enso-viz-image',
      id,
      kind: 'svg',
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect onclick="alert(2)" width="10" height="10"/></svg>',
      reason: 'blank',
    });
    const result = await exportVizImage({ request, ordinal: 1, download, now });
    expect(result).toEqual({ kind: 'svg', reason: 'blank' });
    const [blob] = download.mock.calls[0];
    const text = await (blob as Blob).text();
    expect(text).not.toContain('<script');
    expect(text).not.toContain('onclick');
    expect(text).toContain('<rect');
  });

  it('清洗后不再是 SVG 时按失败处理，不落盘坏文件', async () => {
    const download = vi.fn();
    const request = async (id: number): Promise<VizImageReply> => ({
      type: 'enso-viz-image',
      id,
      kind: 'svg',
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><g',
      reason: 'blank',
    });
    expect(await exportVizImage({ request, ordinal: 1, download, now })).toEqual({
      kind: 'failed',
    });
    expect(download).not.toHaveBeenCalled();
  });
});

describe('sanitizeVizSvg', () => {
  const SVGNS = 'http://www.w3.org/2000/svg';

  const clean = (inner: string): string | null =>
    sanitizeVizSvg(`<svg xmlns="${SVGNS}">${inner}</svg>`);

  it('剥掉 script/style/meta/base/link/iframe/object/embed 元素', () => {
    const out = clean(
      '<script>alert(1)</script><style>@import "https://evil.example/x.css"</style>' +
        '<iframe src="https://evil.example"></iframe><object data="x.swf"></object>' +
        '<embed src="x.swf"/><rect width="10" height="10"/>'
    );
    expect(out).not.toBeNull();
    for (const tag of ['script', 'style', 'iframe', 'object', 'embed'])
      expect(out).not.toContain(`<${tag}`);
    expect(out).toContain('<rect');
  });

  it('foreignObject 里的嵌套 HTML 也清洗，但静态内容保留', () => {
    const out = clean(
      '<foreignObject width="100" height="100"><div xmlns="http://www.w3.org/1999/xhtml">' +
        '<script>alert(1)</script><a href="javascript:alert(1)">x</a>' +
        '<img src="https://evil.example/track.png"/><p style="color:red">正文</p></div></foreignObject>'
    );
    expect(out).not.toBeNull();
    expect(out).not.toContain('<script');
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('evil.example');
    expect(out).toContain('正文');
  });

  it('剥掉 on* 事件属性，大小写不敏感', () => {
    const out = clean(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect onclick="alert(1)" ONCLICK="alert(2)" width="10" height="10"/></svg>'
    );
    expect(out).not.toBeNull();
    expect(out!.toLowerCase()).not.toContain('onclick');
    expect(out!.toLowerCase()).not.toContain('onload');
  });

  it('剥掉 javascript: 与 vbscript: 的 href/action/formaction，保留 http(s) 链接', () => {
    const out = clean(
      '<a href="javascript:alert(1)"><text>bad</text></a>' +
        '<a href="https://example.com"><text>good</text></a>' +
        '<a xlink:href="javascript:alert(1)" xmlns:xlink="http://www.w3.org/1999/xlink"><text>x</text></a>'
    );
    expect(out).not.toBeNull();
    expect(out).not.toContain('javascript:');
    expect(out).toContain('https://example.com');
  });

  it('scheme 里塞 tab/换行的绕过写法（浏览器会剔掉照样执行）也剥掉', () => {
    const out = clean(
      '<a href="java\tscript:alert(1)"><text>a</text></a>' +
        '<a href="java\nscript:alert(1)"><text>b</text></a>' +
        '<a href="  javascript:alert(1)  "><text>c</text></a>' +
        '<a href="JAVAscript:alert(1)"><text>d</text></a>'
    );
    expect(out).not.toBeNull();
    expect(out!.toLowerCase().replace(/[\t\n\r]/g, '')).not.toContain('javascript:');
  });

  it('SMIL 动画元素能复活外链 href，一律剥掉（对静态导出本无意义）', () => {
    const out = clean(
      '<use href="#ok"><set attributeName="href" to="https://evil.example/s.svg#x"/></use>' +
        '<rect width="10" height="10"><animate attributeName="x" from="0" to="10"/></rect>'
    );
    expect(out).not.toBeNull();
    expect(out).not.toContain('<set');
    expect(out).not.toContain('<animate');
    expect(out).not.toContain('evil.example');
    expect(out).toContain('href="#ok"');
  });

  it('image/src 指向用户本地文件的相对路径剥掉，data: 内联保留', () => {
    const out = clean(
      '<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">' +
        '<img src="../../etc/passwd"/><img src="/etc/passwd"/>' +
        '<img src="data:image/png;base64,AAAA" id="ok"/></div></foreignObject>'
    );
    expect(out).not.toBeNull();
    expect(out).not.toContain('passwd');
    expect(out).toContain('data:image/png;base64,AAAA');
  });

  it('被动加载的资源引用只留 data: 与 #片段，外链与相对路径都剥掉', () => {
    const out = clean(
      '<image href="https://evil.example/x.png" width="10" height="10"/>' +
        '<image href="local.png" width="10" height="10"/>' +
        '<use href="#ok"/><use href="https://evil.example/s.svg#x"/>' +
        '<image href="data:image/png;base64,AAAA" width="10" height="10" id="kept"/>'
    );
    expect(out).not.toBeNull();
    expect(out).not.toContain('evil.example');
    expect(out).not.toContain('local.png');
    expect(out).toContain('href="#ok"');
    expect(out).toContain('data:image/png;base64,AAAA');
    expect(out).toContain('id="kept"');
  });

  it('样式里的 url() 只留 data: 与 #片段，防外链随导出复活', () => {
    const out = clean(
      '<rect style="fill:url(#g);stroke-width:2" width="10" height="10"/>' +
        '<circle fill="url(https://evil.example/g.svg#x)" r="5"/>' +
        '<line style="stroke:url(\'https://evil.example/x.svg#g\')" x1="0" y1="0" x2="1" y2="1"/>'
    );
    expect(out).not.toBeNull();
    expect(out).not.toContain('evil.example');
    expect(out).toContain('url(#g)');
  });

  it('解析失败或不是 SVG 时返回 null', () => {
    expect(sanitizeVizSvg('not xml at all <')).toBeNull();
    expect(sanitizeVizSvg('<html><body>x</body></html>')).toBeNull();
    expect(sanitizeVizSvg('<svg xmlns="http://www.w3.org/2000/svg"><g')).toBeNull();
  });

  it('干净内容原样语义保留', () => {
    const input = `<svg xmlns="${SVGNS}" width="100" height="50"><defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs><rect fill="url(#g)" width="100" height="50"/></svg>`;
    const out = sanitizeVizSvg(input);
    expect(out).not.toBeNull();
    expect(out).toContain('linearGradient');
    expect(out).toContain('stop-color="red"');
    expect(out).toContain('url(#g)');
  });

  it('CDATA 包裹的脚本元素照样剥', () => {
    const out = clean('<script><![CDATA[alert(1)]]></script><rect width="5" height="5"/>');
    expect(out).not.toBeNull();
    expect(out).not.toContain('alert');
  });

  it('十层嵌套 foreignObject 里的 script 也剥', () => {
    let inner = '<script>alert(1)</script><b>正文</b>';
    for (let i = 0; i < 10; i += 1)
      inner = `<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">${inner}</div></foreignObject>`;
    const out = clean(inner);
    expect(out).not.toBeNull();
    expect(out).not.toContain('alert');
    expect(out).toContain('正文');
  });

  it('use 的 xlink:href 外链也剥', () => {
    const out = clean(
      '<use xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="https://evil.example/x.svg#g"/>'
    );
    expect(out).not.toBeNull();
    expect(out).not.toContain('evil.example');
  });

  it('style 里带空白/引号的 url() 外链也剥', () => {
    const out = clean('<circle style="fill: url( https://evil.example/x.svg#g )" r="3"/>');
    expect(out).not.toBeNull();
    expect(out).not.toContain('evil.example');
  });

  it('空串/极长串/坏嵌套不抛异常', () => {
    expect(() => sanitizeVizSvg('')).not.toThrow();
    expect(() => sanitizeVizSvg('x'.repeat(100000))).not.toThrow();
    expect(() => sanitizeVizSvg(`<svg xmlns="${SVGNS}">${'<g>'.repeat(500)}`)).not.toThrow();
  });
});
