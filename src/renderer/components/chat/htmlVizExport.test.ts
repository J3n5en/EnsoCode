import { parseHTML } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';
import type { VizImageReply } from './htmlViz';
import { exportVizImage, htmlVizExportFileName, vizBlockOrdinal } from './htmlVizExport';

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
    expect(await (blob as Blob).text()).toBe('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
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
});
