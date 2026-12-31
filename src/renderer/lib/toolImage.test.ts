import { REMOTE_LOCAL_IMAGE_PREFIX_KEY } from '@shared/localImage';
import { afterEach, describe, expect, it } from 'vitest';
import {
  imageGenerationDiagnostic,
  parseImageViewFacts,
  projectedImageSrc,
  toolImageOf,
  toolImageSrc,
} from './toolImage';

const facts = { path: '/tmp/shot.png', size: 2048, width: 1280, height: 720 };
const output = `${JSON.stringify({ ...facts, mimeType: 'image/png' })}\n<source_reference type="file" path="/tmp/shot.png" />`;

describe('ImageGen 标题诊断', () => {
  it('从结构化错误中提取第一条可读的诊断', () => {
    expect(
      imageGenerationDiagnostic('{"items":[],"diagnostics":[null,"  ","  No model ","retry"]}')
    ).toBe('No model');
  });

  it.each([null, '', 'not JSON', '{"diagnostics":["', '{}', '{"diagnostics":"bad"}'])(
    '无可用诊断时保留原来的输出摘要 %s',
    (value) => {
      expect(imageGenerationDiagnostic(value)).toBeNull();
    }
  );
});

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

  describe('外置 imageUrl 渲染与远程代理路由', () => {
    const remoteGlobal = globalThis as Record<string, unknown>;
    const url = `local-image://chat-image/${'f'.repeat(64)}.png`;

    afterEach(() => {
      delete remoteGlobal[REMOTE_LOCAL_IMAGE_PREFIX_KEY];
    });

    it('toolImageOf 支持外置 imageUrl 且保持引用稳定', () => {
      const part = { type: 'image', imageUrl: url, mimeType: 'image/png' };
      expect(toolImageOf([part])).toBe(part);
    });

    it('桌面端原样返回 local-image://，远程 Web 经前缀路由到 /desk/li/', () => {
      expect(toolImageSrc({ imageUrl: url, mimeType: 'image/png' })).toBe(url);
      expect(projectedImageSrc({ imageUrl: url, mimeType: 'image/png' })).toBe(url);

      remoteGlobal[REMOTE_LOCAL_IMAGE_PREFIX_KEY] = '/desk/li/pair-1/';
      const expectedRemote = `/desk/li/pair-1/${encodeURIComponent(url)}`;
      expect(toolImageSrc({ imageUrl: url, mimeType: 'image/png' })).toBe(expectedRemote);
      expect(projectedImageSrc({ imageUrl: url, mimeType: 'image/png' })).toBe(expectedRemote);
    });

    it('内联小图仍回退到 data URL', () => {
      expect(projectedImageSrc({ data: 'AAAA', mimeType: 'image/webp' })).toBe(
        'data:image/webp;base64,AAAA'
      );
    });
  });
});
