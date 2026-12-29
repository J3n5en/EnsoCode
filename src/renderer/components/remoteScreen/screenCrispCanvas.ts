import {
  reconstructDualYuv444Rgba,
  SCREEN_WIRE_MAX_PAYLOAD_BYTES,
  type TilePatchBatch,
  TilePatchMode,
  type Yuv420Planes,
} from '@shared/computer/screenWire';

const VERTEX_SHADER = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  vUv.y = 1.0 - vUv.y;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

/** 离屏 Pass：帧缓冲行 0 必须对应画面顶行（与 texImage2D(VideoFrame) 的上传方向一致），不做翻转 */
const FBO_VERTEX_SHADER = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

/** 显示 Pass：整数物理倍率走 NEAREST 零模糊；非整数倍率叠加轻量 CAS 对比度自适应锐化 */
const DISPLAY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uTexelSize;
uniform float uSharpen;

void main() {
  vec3 c = texture(uTex, vUv).rgb;
  if (uSharpen <= 0.001) {
    outColor = vec4(c, 1.0);
    return;
  }
  vec3 n = texture(uTex, vUv + vec2(0.0, -uTexelSize.y)).rgb;
  vec3 s = texture(uTex, vUv + vec2(0.0,  uTexelSize.y)).rgb;
  vec3 w = texture(uTex, vUv + vec2(-uTexelSize.x, 0.0)).rgb;
  vec3 e = texture(uTex, vUv + vec2( uTexelSize.x, 0.0)).rgb;
  vec3 mn = min(c, min(min(n, s), min(w, e)));
  vec3 mx = max(c, max(max(n, s), max(w, e)));
  vec3 amp = clamp(min(mn, 1.0 - mx) / max(mx, vec3(0.001)), 0.0, 1.0);
  float peak = -1.0 / mix(8.0, 5.0, uSharpen);
  vec3 weight = sqrt(amp) * peak;
  vec3 sharp = clamp((c + (n + s + w + e) * weight) / (1.0 + 4.0 * weight), 0.0, 1.0);
  outColor = vec4(sharp, 1.0);
}`;

/** GPU 内实时把 Main + Aux 双路 4:2:0 纹理还原为 BT.709 全色度 YUV 4:4:4 RGBA */
const DUAL_YUV444_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uMainY;
uniform sampler2D uMainUv;
uniform sampler2D uMainV;
uniform sampler2D uAuxY;
uniform sampler2D uAuxUv;
uniform sampler2D uAuxV;
uniform vec2 uSize;
uniform int uMainInterleaved;
uniform int uAuxInterleaved;
uniform int uHasAux;

vec2 sampleChroma(sampler2D uvTex, sampler2D vTex, ivec2 cCoord, int interleaved) {
  if (interleaved == 1) {
    return texelFetch(uvTex, cCoord, 0).rg;
  }
  return vec2(texelFetch(uvTex, cCoord, 0).r, texelFetch(vTex, cCoord, 0).r);
}

void main() {
  ivec2 px = clamp(ivec2(floor(vUv * uSize)), ivec2(0), ivec2(uSize) - ivec2(1));
  ivec2 base = (px / 2) * 2;
  ivec2 cCoord = px / 2;
  float yVal = texelFetch(uMainY, px, 0).r;
  vec2 uvVal = sampleChroma(uMainUv, uMainV, cCoord, uMainInterleaved);

  if (uHasAux == 1) {
    int ox = px.x & 1;
    int oy = px.y & 1;
    if (ox == 1 && oy == 0) {
      uvVal = vec2(texelFetch(uAuxY, base, 0).r, texelFetch(uAuxY, base + ivec2(1, 0), 0).r);
    } else if (ox == 0 && oy == 1) {
      uvVal = vec2(texelFetch(uAuxY, base + ivec2(0, 1), 0).r, texelFetch(uAuxY, base + ivec2(1, 1), 0).r);
    } else if (ox == 1 && oy == 1) {
      uvVal = sampleChroma(uAuxUv, uAuxV, cCoord, uAuxInterleaved);
    }
  }

  float c = (yVal * 255.0 - 16.0) / 219.0;
  float d = (uvVal.x * 255.0 - 128.0) / 224.0;
  float e = (uvVal.y * 255.0 - 128.0) / 224.0;
  vec3 rgb = clamp(vec3(
    c + 1.5748 * e,
    c - 0.1873 * d - 0.4681 * e,
    c + 1.8556 * d
  ), 0.0, 1.0);
  outColor = vec4(rgb, 1.0);
}`;

/** 判断当前物理显示尺寸是否为视频源尺寸的整数倍（1x / 2x / 3x），用于决定 NEAREST vs CAS */
export function isIntegerPhysicalScale(
  sourceW: number,
  sourceH: number,
  displayPhysW: number,
  displayPhysH: number
): boolean {
  if (sourceW <= 0 || sourceH <= 0 || displayPhysW <= 0 || displayPhysH <= 0) return false;
  const rx = displayPhysW / sourceW;
  const ry = displayPhysH / sourceH;
  const nearInt = (r: number) => r >= 0.99 && Math.abs(r - Math.round(r)) <= 0.015;
  return nearInt(rx) && nearInt(ry);
}

export async function decompressDeflate(
  bytes: Uint8Array,
  maxBytes?: number
): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  const limit = maxBytes && maxBytes > 0 ? maxBytes : SCREEN_WIRE_MAX_PAYLOAD_BYTES;
  try {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    void writer
      .write(copy)
      .then(() => writer.close())
      .catch(() => undefined);
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
        if (total > limit) {
          // 解压炸弹：超过这个脏块应有的像素字节就立刻停手，不再往内存里攒
          await reader.cancel().catch(() => undefined);
          return null;
        }
      }
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

function compileProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string
): WebGLProgram | null {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  if (!vs || !fs) return null;
  gl.shaderSource(vs, vsSrc);
  gl.compileShader(vs);
  gl.shaderSource(fs, fsSrc);
  gl.compileShader(fs);
  if (
    !gl.getShaderParameter(vs, gl.COMPILE_STATUS) ||
    !gl.getShaderParameter(fs, gl.COMPILE_STATUS)
  ) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

/**
 * HiDPI + WebGL2 CAS 锐化 + Dual YUV 4:4:4 + 混合无损脏块帧缓冲渲染器。
 * WebGL2 不可用时自动退回 Canvas 2D，保证测试与受限环境同样可渲染。
 */
export interface CrispScreenRendererOptions {
  onContextLost?: () => void;
  onContextRestored?: () => void;
}

export class CrispScreenRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly options?: CrispScreenRendererOptions;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private displayProg: WebGLProgram | null = null;
  private yuvProg: WebGLProgram | null = null;
  private quadVbo: WebGLBuffer | null = null;
  private fbTex: WebGLTexture | null = null;
  private fbo: WebGLFramebuffer | null = null;
  private yuvTex: WebGLTexture[] = [];
  private sourceW = 0;
  private sourceH = 0;
  private contextLost = false;
  private usedWebGL2 = false;
  private scratchRgba: Uint8Array | null = null;

  private readonly handleContextLost = (ev: Event) => {
    ev.preventDefault();
    this.contextLost = true;
    this.clearGlHandles();
    this.options?.onContextLost?.();
  };

  private readonly handleContextRestored = () => {
    this.contextLost = false;
    this.clearGlHandles();
    this.initContext();
    if (!this.isContextLost()) {
      this.options?.onContextRestored?.();
    }
  };

  constructor(canvas: HTMLCanvasElement, options?: CrispScreenRendererOptions) {
    this.canvas = canvas;
    this.options = options;
    this.canvas.addEventListener?.('webglcontextlost', this.handleContextLost);
    this.canvas.addEventListener?.('webglcontextrestored', this.handleContextRestored);
    this.initContext();
  }

  get usingWebGL2(): boolean {
    return this.gl !== null && !this.isContextLost();
  }

  isContextLost(): boolean {
    if (this.contextLost) return true;
    if (this.gl && typeof this.gl.isContextLost === 'function' && this.gl.isContextLost()) {
      this.contextLost = true;
      return true;
    }
    return this.usedWebGL2 && this.gl === null && this.ctx2d === null;
  }

  private clearGlHandles(): void {
    this.gl = null;
    this.displayProg = null;
    this.yuvProg = null;
    this.quadVbo = null;
    this.fbTex = null;
    this.fbo = null;
    this.yuvTex = [];
    this.sourceW = 0;
    this.sourceH = 0;
  }

  private initContext(): void {
    try {
      const gl = this.canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        desynchronized: true,
        powerPreference: 'high-performance',
      });
      if (gl) {
        this.usedWebGL2 = true;
        if (typeof gl.isContextLost === 'function' && gl.isContextLost()) {
          this.contextLost = true;
          return;
        }
        const displayProg = compileProgram(gl, VERTEX_SHADER, DISPLAY_FRAGMENT_SHADER);
        const yuvProg = compileProgram(gl, FBO_VERTEX_SHADER, DUAL_YUV444_FRAGMENT_SHADER);
        if (displayProg && yuvProg) {
          const quadVbo = gl.createBuffer();
          if (!quadVbo) throw new Error('WebGL2 createBuffer failed');
          gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
          gl.bufferData(
            gl.ARRAY_BUFFER,
            new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
            gl.STATIC_DRAW
          );
          const fbTex = this.createTex(gl);
          const fbo = gl.createFramebuffer();
          if (!fbo) throw new Error('WebGL2 createFramebuffer failed');
          const yuvTex: WebGLTexture[] = [];
          for (let i = 0; i < 6; i += 1) {
            yuvTex.push(this.createTex(gl));
          }
          this.gl = gl;
          this.contextLost = false;
          this.displayProg = displayProg;
          this.yuvProg = yuvProg;
          this.quadVbo = quadVbo;
          this.fbTex = fbTex;
          this.fbo = fbo;
          this.yuvTex = yuvTex;
          return;
        }
      }
    } catch {
      this.clearGlHandles();
    }
    if (this.contextLost) return;
    try {
      this.ctx2d = this.canvas.getContext('2d', { alpha: false });
    } catch {
      this.ctx2d = null;
    }
  }

  private createTex(gl: WebGL2RenderingContext): WebGLTexture {
    const tex = gl.createTexture();
    if (!tex) throw new Error('WebGL2 createTexture failed');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return tex;
  }

  private syncCanvasSize(sourceW: number, sourceH: number): void {
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const rect = this.canvas.getBoundingClientRect?.();
    const targetW = rect && rect.width > 0 ? Math.max(1, Math.round(rect.width * dpr)) : sourceW;
    const targetH = rect && rect.height > 0 ? Math.max(1, Math.round(rect.height * dpr)) : sourceH;
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
  }

  private ensureFramebufferTex(gl: WebGL2RenderingContext, w: number, h: number): void {
    if (this.sourceW === w && this.sourceH === h) return;
    this.sourceW = w;
    this.sourceH = h;
    gl.bindTexture(gl.TEXTURE_2D, this.fbTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  }

  private drawQuad(gl: WebGL2RenderingContext, prog: WebGLProgram): void {
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private presentFramebuffer(): void {
    const gl = this.gl;
    if (!gl || !this.displayProg || !this.fbTex || this.sourceW <= 0 || this.sourceH <= 0) return;
    this.syncCanvasSize(this.sourceW, this.sourceH);
    const nearest = isIntegerPhysicalScale(
      this.sourceW,
      this.sourceH,
      this.canvas.width,
      this.canvas.height
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    // biome-ignore lint/correctness/useHookAtTopLevel: WebGL2 API method, not a React hook
    gl.useProgram(this.displayProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fbTex);
    const filter = nearest ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.uniform1i(gl.getUniformLocation(this.displayProg, 'uTex'), 0);
    gl.uniform2f(
      gl.getUniformLocation(this.displayProg, 'uTexelSize'),
      1 / this.sourceW,
      1 / this.sourceH
    );
    gl.uniform1f(gl.getUniformLocation(this.displayProg, 'uSharpen'), nearest ? 0.0 : 0.35);
    this.drawQuad(gl, this.displayProg);
  }

  /** 单路硬解 VideoFrame 零拷贝上屏 */
  drawVideoFrame(frame: VideoFrame): boolean {
    const w = frame.displayWidth || frame.codedWidth;
    const h = frame.displayHeight || frame.codedHeight;
    if (w <= 0 || h <= 0) return false;
    if (this.isContextLost()) return false;
    const gl = this.gl;
    if (gl && this.fbTex) {
      this.sourceW = w;
      this.sourceH = h;
      gl.bindTexture(gl.TEXTURE_2D, this.fbTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      this.presentFramebuffer();
      return !this.isContextLost();
    }
    if (this.ctx2d) {
      this.sourceW = w;
      this.sourceH = h;
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      this.ctx2d.drawImage(frame as unknown as CanvasImageSource, 0, 0, w, h);
      return true;
    }
    return false;
  }

  /** 双路 H264Yuv444Dual 帧在 GPU Shader 内直接合成为完整 BT.709 4:4:4 画面 */
  drawDualYuv444(
    width: number,
    height: number,
    main: Yuv420Planes,
    aux: Yuv420Planes | null
  ): boolean {
    if (this.isContextLost()) return false;
    const gl = this.gl;
    if (gl && this.yuvProg && this.fbo && this.fbTex) {
      this.ensureFramebufferTex(gl, width, height);
      const uploadPlane = (
        unit: number,
        tex: WebGLTexture,
        data: Uint8Array,
        pw: number,
        ph: number,
        stride: number,
        rg: boolean
      ) => {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rg ? stride >> 1 : stride);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          rg ? gl.RG8 : gl.R8,
          pw,
          ph,
          0,
          rg ? gl.RG : gl.RED,
          gl.UNSIGNED_BYTE,
          data
        );
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      };

      const cw = width >> 1;
      const ch = height >> 1;
      uploadPlane(0, this.yuvTex[0], main.y, width, height, main.yStride, false);
      uploadPlane(1, this.yuvTex[1], main.u, cw, ch, main.uStride, main.uvInterleaved);
      if (!main.uvInterleaved) {
        uploadPlane(2, this.yuvTex[2], main.v, cw, ch, main.vStride, false);
      }
      if (aux) {
        uploadPlane(3, this.yuvTex[3], aux.y, width, height, aux.yStride, false);
        uploadPlane(4, this.yuvTex[4], aux.u, cw, ch, aux.uStride, aux.uvInterleaved);
        if (!aux.uvInterleaved) {
          uploadPlane(5, this.yuvTex[5], aux.v, cw, ch, aux.vStride, false);
        }
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fbTex, 0);
      gl.viewport(0, 0, width, height);
      // biome-ignore lint/correctness/useHookAtTopLevel: WebGL2 API method, not a React hook
      gl.useProgram(this.yuvProg);
      gl.uniform1i(gl.getUniformLocation(this.yuvProg, 'uMainY'), 0);
      gl.uniform1i(gl.getUniformLocation(this.yuvProg, 'uMainUv'), 1);
      gl.uniform1i(gl.getUniformLocation(this.yuvProg, 'uMainV'), 2);
      gl.uniform1i(gl.getUniformLocation(this.yuvProg, 'uAuxY'), 3);
      gl.uniform1i(gl.getUniformLocation(this.yuvProg, 'uAuxUv'), 4);
      gl.uniform1i(gl.getUniformLocation(this.yuvProg, 'uAuxV'), 5);
      gl.uniform2f(gl.getUniformLocation(this.yuvProg, 'uSize'), width, height);
      gl.uniform1i(
        gl.getUniformLocation(this.yuvProg, 'uMainInterleaved'),
        main.uvInterleaved ? 1 : 0
      );
      gl.uniform1i(
        gl.getUniformLocation(this.yuvProg, 'uAuxInterleaved'),
        aux?.uvInterleaved ? 1 : 0
      );
      gl.uniform1i(gl.getUniformLocation(this.yuvProg, 'uHasAux'), aux ? 1 : 0);
      this.drawQuad(gl, this.yuvProg);
      this.presentFramebuffer();
      return !this.isContextLost();
    }

    if (this.ctx2d) {
      this.sourceW = width;
      this.sourceH = height;
      const needed = width * height * 4;
      if (!this.scratchRgba || this.scratchRgba.byteLength < needed) {
        this.scratchRgba = new Uint8Array(needed);
      }
      const rgba = reconstructDualYuv444Rgba(width, height, main, aux, this.scratchRgba);
      if (this.canvas.width !== width || this.canvas.height !== height) {
        this.canvas.width = width;
        this.canvas.height = height;
      }
      if (typeof ImageData !== 'undefined') {
        const clamped = new Uint8ClampedArray(width * height * 4);
        clamped.set(rgba.subarray(0, width * height * 4));
        this.ctx2d.putImageData(new ImageData(clamped, width, height), 0, 0);
      }
      return true;
    }
    return false;
  }

  /** 将混合无损脏块（Solid / Raw / Deflate RGBA）叠加到持久帧缓冲并重绘 */
  async applyTilePatchBatch(
    batch: TilePatchBatch,
    frameWidth: number,
    frameHeight: number
  ): Promise<void> {
    if (frameWidth <= 0 || frameHeight <= 0 || batch.tiles.length === 0) return;
    if (this.isContextLost()) return;
    const gl = this.gl;
    if (gl && this.fbTex && this.fbo) {
      this.ensureFramebufferTex(gl, frameWidth, frameHeight);
      for (const tile of batch.tiles) {
        if (tile.mode === TilePatchMode.SolidRgba && tile.data.byteLength >= 4) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
          gl.framebufferTexture2D(
            gl.FRAMEBUFFER,
            gl.COLOR_ATTACHMENT0,
            gl.TEXTURE_2D,
            this.fbTex,
            0
          );
          gl.enable(gl.SCISSOR_TEST);
          gl.scissor(tile.x, tile.y, tile.w, tile.h);
          gl.clearColor(
            tile.data[0] / 255,
            tile.data[1] / 255,
            tile.data[2] / 255,
            tile.data[3] / 255
          );
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.disable(gl.SCISSOR_TEST);
          continue;
        }
        const pixels =
          tile.mode === TilePatchMode.DeflateRgba
            ? await decompressDeflate(tile.data, tile.w * tile.h * 4)
            : tile.data;
        if (this.isContextLost() || this.gl !== gl || !this.fbTex) return;
        if (!pixels || pixels.byteLength < tile.w * tile.h * 4) continue;
        gl.bindTexture(gl.TEXTURE_2D, this.fbTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          tile.x,
          tile.y,
          tile.w,
          tile.h,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          pixels
        );
      }
      this.presentFramebuffer();
      return;
    }

    if (this.ctx2d) {
      if (this.canvas.width !== frameWidth || this.canvas.height !== frameHeight) {
        this.canvas.width = frameWidth;
        this.canvas.height = frameHeight;
      }
      for (const tile of batch.tiles) {
        if (tile.mode === TilePatchMode.SolidRgba && tile.data.byteLength >= 4) {
          this.ctx2d.fillStyle = `rgb(${tile.data[0]}, ${tile.data[1]}, ${tile.data[2]})`;
          this.ctx2d.fillRect(tile.x, tile.y, tile.w, tile.h);
          continue;
        }
        const pixels =
          tile.mode === TilePatchMode.DeflateRgba
            ? await decompressDeflate(tile.data, tile.w * tile.h * 4)
            : tile.data;
        if (
          !pixels ||
          pixels.byteLength < tile.w * tile.h * 4 ||
          typeof ImageData === 'undefined'
        ) {
          continue;
        }
        const clamped = new Uint8ClampedArray(tile.w * tile.h * 4);
        clamped.set(pixels.subarray(0, tile.w * tile.h * 4));
        this.ctx2d.putImageData(new ImageData(clamped, tile.w, tile.h), tile.x, tile.y);
      }
    }
  }

  dispose(): void {
    this.canvas.removeEventListener?.('webglcontextlost', this.handleContextLost);
    this.canvas.removeEventListener?.('webglcontextrestored', this.handleContextRestored);
    const gl = this.gl;
    if (gl && !(typeof gl.isContextLost === 'function' && gl.isContextLost())) {
      if (this.displayProg) gl.deleteProgram(this.displayProg);
      if (this.yuvProg) gl.deleteProgram(this.yuvProg);
      if (this.quadVbo) gl.deleteBuffer(this.quadVbo);
      if (this.fbTex) gl.deleteTexture(this.fbTex);
      if (this.fbo) gl.deleteFramebuffer(this.fbo);
      for (const tex of this.yuvTex) gl.deleteTexture(tex);
    }
    this.clearGlHandles();
    this.ctx2d = null;
    this.contextLost = false;
  }
}
