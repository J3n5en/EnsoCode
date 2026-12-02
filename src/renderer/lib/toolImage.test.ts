import { describe, expect, it } from 'vitest';
import { parseImageViewFacts, toolImageOf, toolImageSrc } from './toolImage';

const facts = { path: '/tmp/shot.png', size: 2048, width: 1280, height: 720 };
const output = `${JSON.stringify({ ...facts, mimeType: 'image/png' })}\n<source_reference type="file" path="/tmp/shot.png" />`;

describe('image_view 结果里的图片', () => {
  it('取第一个可显示的图片块，并保留原对象引用', () => {
    const part = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
    const content = [{ type: 'text', text: output }, part];
    expect(toolImageOf(content)).toBe(part);
  });

  it('有可显示的图时优先取它，跳过前面显示不了的图片块', () => {
    const svg = { type: 'image', data: 'PHN2Zz4=', mimeType: 'image/svg+xml' };
    const part = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
    expect(toolImageOf([svg, part])).toBe(part);
  });

  it('只有显示不了的图片块时照样带上，交给预览写明「图片无法显示」；没有图片块才是没有', () => {
    const empty = { type: 'image', data: '', mimeType: 'image/png' };
    const svg = { type: 'image', data: 'PHN2Zz4=', mimeType: 'image/svg+xml' };
    expect(toolImageOf([empty])).toBe(empty);
    expect(toolImageOf([svg])).toBe(svg);
    expect(toolImageOf([{ type: 'text', text: 'x' }])).toBeUndefined();
    expect(toolImageOf([{ type: 'image', mimeType: 'image/png' }])).toBeUndefined();
  });

  it('元数据只解析第一行 JSON；不是 JSON 时返回 null', () => {
    expect(parseImageViewFacts(output)).toEqual(facts);
    expect(parseImageViewFacts('path is out of scope')).toBeNull();
    expect(parseImageViewFacts(null)).toBeNull();
  });

  it('有图片字节时直接拼 data URL，不按路径读宿主文件', () => {
    expect(toolImageSrc({ data: 'AAAA', mimeType: 'image/png' })).toBe(
      'data:image/png;base64,AAAA'
    );
  });

  it('没有图片字节就没有地址，不退回到路径', () => {
    expect(toolImageSrc(undefined)).toBeNull();
    expect(toolImageSrc({ data: '', mimeType: 'image/png' })).toBeNull();
  });

  it('白名单外的格式不拼地址', () => {
    expect(toolImageSrc({ data: 'PHN2Zz4=', mimeType: 'image/svg+xml' })).toBeNull();
    expect(toolImageSrc({ data: 'AAAA', mimeType: 'text/html' })).toBeNull();
  });
});
