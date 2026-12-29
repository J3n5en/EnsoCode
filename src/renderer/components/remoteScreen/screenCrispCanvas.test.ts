import { describe, expect, it, vi } from 'vitest';
import { CrispScreenRenderer, decompressDeflate } from './screenCrispCanvas';

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  void writer.write(copy).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

describe('screenCrispCanvas deflate tiles', () => {
  it('refuses to inflate a tile past its pixel budget', async () => {
    const tilePixels = new Uint8Array(4 * 4 * 4).fill(0x11);
    const bomb = await deflateRaw(new Uint8Array(4 * 1024 * 1024));
    expect(bomb.byteLength).toBeLessThan(16 * 1024);
    expect(await decompressDeflate(bomb, tilePixels.byteLength)).toBeNull();

    const ok = await deflateRaw(tilePixels);
    const inflated = await decompressDeflate(ok, tilePixels.byteLength);
    expect(inflated?.byteLength).toBe(tilePixels.byteLength);
    expect(Array.from(inflated ?? [])).toEqual(Array.from(tilePixels));
  });

  it('tracks WebGL2 context loss, stops reporting drawn frames, and recovers on restore', () => {
    let lost = false;
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const makeGl = (): WebGL2RenderingContext =>
      ({
        VERTEX_SHADER: 1,
        FRAGMENT_SHADER: 2,
        COMPILE_STATUS: 3,
        LINK_STATUS: 4,
        ARRAY_BUFFER: 5,
        STATIC_DRAW: 6,
        TEXTURE_2D: 7,
        TEXTURE_WRAP_S: 8,
        TEXTURE_WRAP_T: 9,
        TEXTURE_MIN_FILTER: 10,
        TEXTURE_MAG_FILTER: 11,
        CLAMP_TO_EDGE: 12,
        NEAREST: 13,
        LINEAR: 14,
        FRAMEBUFFER: 15,
        TEXTURE0: 16,
        RGBA: 17,
        UNSIGNED_BYTE: 18,
        FLOAT: 19,
        TRIANGLE_STRIP: 20,
        isContextLost: () => lost,
        createShader: () => ({}),
        shaderSource: () => {},
        compileShader: () => {},
        getShaderParameter: () => true,
        deleteShader: () => {},
        createProgram: () => ({}),
        attachShader: () => {},
        linkProgram: () => {},
        getProgramParameter: () => true,
        deleteProgram: () => {},
        createBuffer: () => ({}),
        bindBuffer: () => {},
        bufferData: () => {},
        deleteBuffer: () => {},
        createTexture: () => ({}),
        bindTexture: () => {},
        texParameteri: () => {},
        deleteTexture: () => {},
        createFramebuffer: () => ({}),
        bindFramebuffer: () => {},
        deleteFramebuffer: () => {},
        viewport: () => {},
        useProgram: () => {},
        activeTexture: () => {},
        getUniformLocation: () => ({}),
        uniform1i: () => {},
        uniform2f: () => {},
        uniform1f: () => {},
        getAttribLocation: () => 0,
        enableVertexAttribArray: () => {},
        vertexAttribPointer: () => {},
        drawArrays: () => {},
        texImage2D: vi.fn(),
      }) as unknown as WebGL2RenderingContext;

    const canvas = {
      width: 0,
      height: 0,
      getBoundingClientRect: () => ({ width: 320, height: 180 }),
      getContext: (type: string) => (type === 'webgl2' ? makeGl() : null),
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    } as unknown as HTMLCanvasElement;

    const onContextLost = vi.fn();
    const onContextRestored = vi.fn();
    const renderer = new CrispScreenRenderer(canvas, { onContextLost, onContextRestored });
    const frame = { displayWidth: 320, displayHeight: 180 } as unknown as VideoFrame;

    expect(renderer.usingWebGL2).toBe(true);
    expect(renderer.isContextLost()).toBe(false);
    expect(renderer.drawVideoFrame(frame)).toBe(true);

    // 模拟 iOS 切后台导致 WebGL2 上下文丢失
    lost = true;
    const lostEvent = { preventDefault: vi.fn() } as unknown as Event;
    for (const fn of listeners.get('webglcontextlost') ?? []) fn(lostEvent);
    expect(lostEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(onContextLost).toHaveBeenCalledTimes(1);
    expect(renderer.isContextLost()).toBe(true);
    expect(renderer.drawVideoFrame(frame)).toBe(false);

    // 模拟回前台后 WebGL2 上下文恢复
    lost = false;
    for (const fn of listeners.get('webglcontextrestored') ?? []) fn({} as Event);
    expect(onContextRestored).toHaveBeenCalledTimes(1);
    expect(renderer.isContextLost()).toBe(false);
    expect(renderer.usingWebGL2).toBe(true);
    expect(renderer.drawVideoFrame(frame)).toBe(true);

    renderer.dispose();
    expect(listeners.get('webglcontextlost')?.size ?? 0).toBe(0);
    expect(listeners.get('webglcontextrestored')?.size ?? 0).toBe(0);
  });

  it('clears GL handles and stays context-lost when resource creation fails mid-restore', () => {
    let failTexture = false;
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const makeGl = (): WebGL2RenderingContext =>
      ({
        VERTEX_SHADER: 1,
        FRAGMENT_SHADER: 2,
        COMPILE_STATUS: 3,
        LINK_STATUS: 4,
        ARRAY_BUFFER: 5,
        STATIC_DRAW: 6,
        TEXTURE_2D: 7,
        TEXTURE_WRAP_S: 8,
        TEXTURE_WRAP_T: 9,
        TEXTURE_MIN_FILTER: 10,
        TEXTURE_MAG_FILTER: 11,
        CLAMP_TO_EDGE: 12,
        NEAREST: 13,
        LINEAR: 14,
        FRAMEBUFFER: 15,
        TEXTURE0: 16,
        RGBA: 17,
        UNSIGNED_BYTE: 18,
        FLOAT: 19,
        TRIANGLE_STRIP: 20,
        isContextLost: () => false,
        createShader: () => ({}),
        shaderSource: () => {},
        compileShader: () => {},
        getShaderParameter: () => true,
        deleteShader: () => {},
        createProgram: () => ({}),
        attachShader: () => {},
        linkProgram: () => {},
        getProgramParameter: () => true,
        deleteProgram: () => {},
        createBuffer: () => ({}),
        bindBuffer: () => {},
        bufferData: () => {},
        deleteBuffer: () => {},
        createTexture: () => (failTexture ? null : {}),
        bindTexture: () => {},
        texParameteri: () => {},
        deleteTexture: () => {},
        createFramebuffer: () => ({}),
        bindFramebuffer: () => {},
        deleteFramebuffer: () => {},
      }) as unknown as WebGL2RenderingContext;

    const canvas = {
      width: 0,
      height: 0,
      getBoundingClientRect: () => ({ width: 320, height: 180 }),
      getContext: (type: string) => (type === 'webgl2' ? makeGl() : null),
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    } as unknown as HTMLCanvasElement;

    const onContextRestored = vi.fn();
    const renderer = new CrispScreenRenderer(canvas, { onContextRestored });
    expect(renderer.usingWebGL2).toBe(true);

    for (const fn of listeners.get('webglcontextlost') ?? [])
      fn({ preventDefault: vi.fn() } as unknown as Event);
    failTexture = true;
    for (const fn of listeners.get('webglcontextrestored') ?? []) fn({} as Event);

    expect(renderer.usingWebGL2).toBe(false);
    expect(renderer.isContextLost()).toBe(true);
    expect(onContextRestored).not.toHaveBeenCalled();
    renderer.dispose();
  });
});
