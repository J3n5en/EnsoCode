/**
 * EnsoCode 原生远程桌面二进制帧协议（ENSV v1），TS 与 native/screen-stream Rust 字节级对齐。
 *
 * 24 字节小端帧头：
 *   [0..4]   magic       = 0x56534E45 ("ENSV" LE)
 *   [4]      version     = 1
 *   [5]      codec       = 1(H264AnnexB) | 2(HevcAnnexB) | 3(H264Yuv444Dual) | 4(TilePatchBatch)
 *   [6]      flags       = bit0 KEYFRAME | bit1 HYBRID_MASK | bit2 FULL_RANGE
 *   [7]      reserved    = 0
 *   [8..12]  seq         = u32 LE
 *   [12..14] width       = u16 LE
 *   [14..16] height      = u16 LE
 *   [16..20] timestampMs = u32 LE
 *   [20..24] payloadLen  = u32 LE
 *   [24..]   payload
 */

export const SCREEN_WIRE_MAGIC = 0x56534e45;
export const SCREEN_WIRE_VERSION = 1;
export const SCREEN_WIRE_HEADER_BYTES = 24;
/** 单帧最大 16 MiB，防畸形包触发 OOM */
export const SCREEN_WIRE_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

export enum ScreenWireCodec {
  H264AnnexB = 1,
  HevcAnnexB = 2,
  H264Yuv444Dual = 3,
  TilePatchBatch = 4,
}

export const ScreenWireFlags = {
  KEYFRAME: 1 << 0,
  HYBRID_MASK: 1 << 1,
  FULL_RANGE: 1 << 2,
} as const;

export interface ScreenWirePacket {
  codec: ScreenWireCodec;
  flags: number;
  seq: number;
  width: number;
  height: number;
  timestampMs: number;
  payload: Uint8Array;
}

export function isScreenWireCodec(value: number): value is ScreenWireCodec {
  return (
    value === ScreenWireCodec.H264AnnexB ||
    value === ScreenWireCodec.HevcAnnexB ||
    value === ScreenWireCodec.H264Yuv444Dual ||
    value === ScreenWireCodec.TilePatchBatch
  );
}

export function encodeScreenWirePacket(packet: ScreenWirePacket): Uint8Array {
  const payloadLen = packet.payload.byteLength;
  const out = new Uint8Array(SCREEN_WIRE_HEADER_BYTES + payloadLen);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(0, SCREEN_WIRE_MAGIC, true);
  dv.setUint8(4, SCREEN_WIRE_VERSION);
  dv.setUint8(5, packet.codec);
  dv.setUint8(6, packet.flags & 0xff);
  dv.setUint8(7, 0);
  dv.setUint32(8, packet.seq >>> 0, true);
  dv.setUint16(12, packet.width & 0xffff, true);
  dv.setUint16(14, packet.height & 0xffff, true);
  dv.setUint32(16, packet.timestampMs >>> 0, true);
  dv.setUint32(20, payloadLen >>> 0, true);
  out.set(packet.payload, SCREEN_WIRE_HEADER_BYTES);
  return out;
}

export function decodeScreenWirePacket(bytes: Uint8Array): ScreenWirePacket | null {
  if (bytes.byteLength < SCREEN_WIRE_HEADER_BYTES) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== SCREEN_WIRE_MAGIC) return null;
  if (dv.getUint8(4) !== SCREEN_WIRE_VERSION) return null;
  const codec = dv.getUint8(5);
  if (!isScreenWireCodec(codec)) return null;
  const flags = dv.getUint8(6);
  const seq = dv.getUint32(8, true);
  const width = dv.getUint16(12, true);
  const height = dv.getUint16(14, true);
  const timestampMs = dv.getUint32(16, true);
  const payloadLen = dv.getUint32(20, true);
  if (
    payloadLen > SCREEN_WIRE_MAX_PAYLOAD_BYTES ||
    bytes.byteLength < SCREEN_WIRE_HEADER_BYTES + payloadLen
  ) {
    return null;
  }
  const payload = bytes.subarray(SCREEN_WIRE_HEADER_BYTES, SCREEN_WIRE_HEADER_BYTES + payloadLen);
  return { codec, flags, seq, width, height, timestampMs, payload };
}

/** 增量拆包器：用于从 stdout 二进制管道持续读取粘包/半包 ENSV 帧 */
export class ScreenWireStreamParser {
  private buf: Uint8Array<ArrayBuffer> = new Uint8Array(0);

  push(chunk: Uint8Array, onPacket: (packet: ScreenWirePacket, raw: Uint8Array) => void): void {
    if (chunk.byteLength === 0) return;
    if (this.buf.byteLength === 0) {
      const copy = new Uint8Array(chunk.byteLength);
      copy.set(chunk);
      this.buf = copy;
    } else {
      const next = new Uint8Array(this.buf.byteLength + chunk.byteLength);
      next.set(this.buf, 0);
      next.set(chunk, this.buf.byteLength);
      this.buf = next;
    }

    let offset = 0;
    while (this.buf.byteLength - offset >= SCREEN_WIRE_HEADER_BYTES) {
      const dv = new DataView(
        this.buf.buffer,
        this.buf.byteOffset + offset,
        SCREEN_WIRE_HEADER_BYTES
      );
      if (dv.getUint32(0, true) !== SCREEN_WIRE_MAGIC) {
        // 向前寻址下一个 ENSV 魔数，防止单次错位拖死流
        offset += 1;
        continue;
      }
      const version = dv.getUint8(4);
      const codec = dv.getUint8(5);
      const payloadLen = dv.getUint32(20, true);
      if (
        version !== SCREEN_WIRE_VERSION ||
        !isScreenWireCodec(codec) ||
        payloadLen > SCREEN_WIRE_MAX_PAYLOAD_BYTES
      ) {
        offset += 4;
        continue;
      }
      const total = SCREEN_WIRE_HEADER_BYTES + payloadLen;
      if (this.buf.byteLength - offset < total) break;
      const raw = this.buf.slice(offset, offset + total);
      const parsed = decodeScreenWirePacket(raw);
      offset += total;
      if (parsed) onPacket(parsed, raw);
    }

    if (offset > 0) {
      this.buf = offset >= this.buf.byteLength ? new Uint8Array(0) : this.buf.slice(offset);
    }
  }

  reset(): void {
    this.buf = new Uint8Array(0);
  }
}

// ---------- Dual YUV 4:4:4 载荷封包与像素拆合 ----------

export interface DualYuv444Payload {
  mainAnnexB: Uint8Array;
  auxAnnexB: Uint8Array;
}

export function encodeDualYuv444Payload(mainAnnexB: Uint8Array, auxAnnexB: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + mainAnnexB.byteLength + auxAnnexB.byteLength);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(0, mainAnnexB.byteLength >>> 0, true);
  out.set(mainAnnexB, 4);
  out.set(auxAnnexB, 4 + mainAnnexB.byteLength);
  return out;
}

export function decodeDualYuv444Payload(payload: Uint8Array): DualYuv444Payload | null {
  if (payload.byteLength < 6) return null;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const mainLen = dv.getUint32(0, true);
  const end = 4 + mainLen;
  if (mainLen === 0 || end >= payload.byteLength) return null;
  return {
    mainAnnexB: payload.subarray(4, end),
    auxAnnexB: payload.subarray(end),
  };
}

export interface Yuv420Planes {
  y: Uint8Array;
  yStride: number;
  u: Uint8Array;
  uStride: number;
  v: Uint8Array;
  vStride: number;
  /** true = NV12/NV21 交错 UV 放在 u 平面；false = I420 独立 u + v 平面 */
  uvInterleaved: boolean;
  vuOrder?: boolean;
}

function clampByte(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : n | 0;
}

/**
 * 将全色度 RGBA8888 拆成 Main + Aux 两帧标准 4:2:0 NV12（BT.709 Video Range）：
 * - Main: 完整 Y + 每个 2×2 块左上角 (2i, 2j) 的 U/V（单独解码也是标准 4:2:0 画面）
 * - Aux.Y: 存放同块右上 (2i+1, 2j) 与左下 (2i, 2j+1) 的 U/V（两列交错）
 * - Aux.UV: 存放同块右下 (2i+1, 2j+1) 的 U/V
 */
export function splitRgbaToDualNv12(
  rgba: Uint8Array,
  width: number,
  height: number
): { main: Yuv420Planes; aux: Yuv420Planes } {
  if (width < 2 || height < 2 || (width & 1) !== 0 || (height & 1) !== 0) {
    throw new Error('Dual YUV 4:4:4 requires even dimensions >= 2x2');
  }
  const ySize = width * height;
  const uvHeight = height >> 1;
  const uvSize = width * uvHeight;
  const mainY = new Uint8Array(ySize);
  const mainUv = new Uint8Array(uvSize);
  const auxY = new Uint8Array(ySize);
  const auxUv = new Uint8Array(uvSize);

  const toYuv = (idx: number): [number, number, number] => {
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    // BT.709 limited range (Y: 16..235, U/V: 16..240)
    const y = clampByte(((47 * r + 157 * g + 16 * b + 128) >> 8) + 16);
    const u = clampByte(((-26 * r - 87 * g + 112 * b + 128) >> 8) + 128);
    const v = clampByte(((112 * r - 102 * g - 10 * b + 128) >> 8) + 128);
    return [y, u, v];
  };

  for (let row = 0; row < height; row += 2) {
    const uvRowOff = (row >> 1) * width;
    for (let col = 0; col < width; col += 2) {
      const i00 = (row * width + col) * 4;
      const i10 = (row * width + col + 1) * 4;
      const i01 = ((row + 1) * width + col) * 4;
      const i11 = ((row + 1) * width + col + 1) * 4;

      const [y00, u00, v00] = toYuv(i00);
      const [y10, u10, v10] = toYuv(i10);
      const [y01, u01, v01] = toYuv(i01);
      const [y11, u11, v11] = toYuv(i11);

      const p00 = row * width + col;
      const p01 = (row + 1) * width + col;
      mainY[p00] = y00;
      mainY[p00 + 1] = y10;
      mainY[p01] = y01;
      mainY[p01 + 1] = y11;

      mainUv[uvRowOff + col] = u00;
      mainUv[uvRowOff + col + 1] = v00;

      auxY[p00] = u10;
      auxY[p00 + 1] = v10;
      auxY[p01] = u01;
      auxY[p01 + 1] = v01;

      auxUv[uvRowOff + col] = u11;
      auxUv[uvRowOff + col + 1] = v11;
    }
  }

  return {
    main: {
      y: mainY,
      yStride: width,
      u: mainUv,
      uStride: width,
      v: new Uint8Array(0),
      vStride: 0,
      uvInterleaved: true,
    },
    aux: {
      y: auxY,
      yStride: width,
      u: auxUv,
      uStride: width,
      v: new Uint8Array(0),
      vStride: 0,
      uvInterleaved: true,
    },
  };
}

/**
 * 将解码后的 Main + Aux 4:2:0 帧还原为 BT.709 RGBA8888（供 CPU 兜底与单测校验）；
 * 若 aux 为 null 则平滑退回 Main 4:2:0 解码。
 */
export function reconstructDualYuv444Rgba(
  width: number,
  height: number,
  main: Yuv420Planes,
  aux: Yuv420Planes | null,
  out?: Uint8Array
): Uint8Array {
  if (width < 2 || height < 2 || (width & 1) !== 0 || (height & 1) !== 0) {
    throw new Error('Dual YUV 4:4:4 requires even dimensions >= 2x2');
  }
  const rgba =
    out && out.byteLength >= width * height * 4 ? out : new Uint8Array(width * height * 4);

  const readUv = (plane: Yuv420Planes, cx: number, cy: number): [number, number] => {
    if (plane.uvInterleaved) {
      const off = cy * plane.uStride + (cx << 1);
      return plane.vuOrder ? [plane.u[off + 1], plane.u[off]] : [plane.u[off], plane.u[off + 1]];
    }
    return [plane.u[cy * plane.uStride + cx], plane.v[cy * plane.vStride + cx]];
  };

  const writeRgba = (dst: number, yVal: number, uVal: number, vVal: number) => {
    // BT.709 limited range inverse
    const c = yVal - 16;
    const d = uVal - 128;
    const e = vVal - 128;
    const yScaled = 298 * c;
    rgba[dst] = clampByte((yScaled + 459 * e + 128) >> 8);
    rgba[dst + 1] = clampByte((yScaled - 55 * d - 136 * e + 128) >> 8);
    rgba[dst + 2] = clampByte((yScaled + 541 * d + 128) >> 8);
    rgba[dst + 3] = 255;
  };

  for (let row = 0; row < height; row += 2) {
    const cy = row >> 1;
    const my0 = row * main.yStride;
    const my1 = (row + 1) * main.yStride;
    const ay0 = aux ? row * aux.yStride : 0;
    const ay1 = aux ? (row + 1) * aux.yStride : 0;
    for (let col = 0; col < width; col += 2) {
      const cx = col >> 1;
      const [mu, mv] = readUv(main, cx, cy);
      const y00 = main.y[my0 + col];
      const y10 = main.y[my0 + col + 1];
      const y01 = main.y[my1 + col];
      const y11 = main.y[my1 + col + 1];

      const dst00 = (row * width + col) * 4;
      const dst10 = dst00 + 4;
      const dst01 = ((row + 1) * width + col) * 4;
      const dst11 = dst01 + 4;

      writeRgba(dst00, y00, mu, mv);
      if (aux) {
        const u10 = aux.y[ay0 + col];
        const v10 = aux.y[ay0 + col + 1];
        const u01 = aux.y[ay1 + col];
        const v01 = aux.y[ay1 + col + 1];
        const [u11, v11] = readUv(aux, cx, cy);
        writeRgba(dst10, y10, u10, v10);
        writeRgba(dst01, y01, u01, v01);
        writeRgba(dst11, y11, u11, v11);
      } else {
        writeRgba(dst10, y10, mu, mv);
        writeRgba(dst01, y01, mu, mv);
        writeRgba(dst11, y11, mu, mv);
      }
    }
  }
  return rgba;
}

// ---------- 混合无损脏块批协议（TilePatchBatch） ----------

export enum TilePatchMode {
  SolidRgba = 0,
  RawRgba = 1,
  DeflateRgba = 2,
}

export interface TilePatch {
  x: number;
  y: number;
  w: number;
  h: number;
  mode: TilePatchMode;
  data: Uint8Array;
}

export interface TilePatchBatch {
  cols: number;
  rows: number;
  tileSize: number;
  tiles: TilePatch[];
}

export function encodeTilePatchBatch(batch: TilePatchBatch): Uint8Array {
  let total = 8;
  for (const tile of batch.tiles) {
    total += 13 + tile.data.byteLength;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint16(0, batch.cols & 0xffff, true);
  dv.setUint16(2, batch.rows & 0xffff, true);
  dv.setUint16(4, batch.tileSize & 0xffff, true);
  dv.setUint16(6, batch.tiles.length & 0xffff, true);
  let off = 8;
  for (const tile of batch.tiles) {
    dv.setUint16(off, tile.x & 0xffff, true);
    dv.setUint16(off + 2, tile.y & 0xffff, true);
    dv.setUint16(off + 4, tile.w & 0xffff, true);
    dv.setUint16(off + 6, tile.h & 0xffff, true);
    dv.setUint8(off + 8, tile.mode);
    dv.setUint32(off + 9, tile.data.byteLength >>> 0, true);
    out.set(tile.data, off + 13);
    off += 13 + tile.data.byteLength;
  }
  return out;
}

export function decodeTilePatchBatch(payload: Uint8Array): TilePatchBatch | null {
  if (payload.byteLength < 8) return null;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const cols = dv.getUint16(0, true);
  const rows = dv.getUint16(2, true);
  const tileSize = dv.getUint16(4, true);
  const count = dv.getUint16(6, true);
  const maxGridAxis = 1024;
  if (
    cols === 0 ||
    rows === 0 ||
    tileSize === 0 ||
    cols > maxGridAxis ||
    rows > maxGridAxis ||
    tileSize > maxGridAxis
  ) {
    return null;
  }
  const frameWidth = cols * tileSize;
  const frameHeight = rows * tileSize;
  const tiles: TilePatch[] = [];
  let off = 8;
  for (let i = 0; i < count; i += 1) {
    if (off + 13 > payload.byteLength) return null;
    const x = dv.getUint16(off, true);
    const y = dv.getUint16(off + 2, true);
    const w = dv.getUint16(off + 4, true);
    const h = dv.getUint16(off + 6, true);
    const mode = dv.getUint8(off + 8) as TilePatchMode;
    const len = dv.getUint32(off + 9, true);
    if (
      (mode !== TilePatchMode.SolidRgba &&
        mode !== TilePatchMode.RawRgba &&
        mode !== TilePatchMode.DeflateRgba) ||
      w === 0 ||
      h === 0 ||
      x + w > frameWidth ||
      y + h > frameHeight ||
      off + 13 + len > payload.byteLength
    ) {
      return null;
    }
    const data = payload.subarray(off + 13, off + 13 + len);
    tiles.push({ x, y, w, h, mode, data });
    off += 13 + len;
  }
  return { cols, rows, tileSize, tiles };
}

// ---------- DataChannel 分片重组（规避 SCTP 单消息上限，16 KiB 安全片） ----------

const CHUNK_MAGIC = 0x43444e45; // "ENDC" LE
const CHUNK_HEADER_BYTES = 12;
export const SCREEN_DC_MAX_CHUNK_BYTES = 16_384;

export function chunkMediaMessage(
  msgId: number,
  message: Uint8Array,
  maxChunkBytes = SCREEN_DC_MAX_CHUNK_BYTES
): Uint8Array[] {
  const payloadCap = Math.max(64, maxChunkBytes - CHUNK_HEADER_BYTES);
  const totalParts = Math.max(1, Math.ceil(message.byteLength / payloadCap));
  const out: Uint8Array[] = [];
  for (let part = 0; part < totalParts; part += 1) {
    const start = part * payloadCap;
    const slice = message.subarray(start, Math.min(message.byteLength, start + payloadCap));
    const frame = new Uint8Array(CHUNK_HEADER_BYTES + slice.byteLength);
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    dv.setUint32(0, CHUNK_MAGIC, true);
    dv.setUint32(4, msgId >>> 0, true);
    dv.setUint16(8, part & 0xffff, true);
    dv.setUint16(10, totalParts & 0xffff, true);
    frame.set(slice, CHUNK_HEADER_BYTES);
    out.push(frame);
  }
  return out;
}

export class MediaChunkReassembler {
  private readonly pending = new Map<
    number,
    { total: number; received: number; parts: Array<Uint8Array | undefined>; totalBytes: number }
  >();
  private readonly maxInFlight: number;
  private readonly maxMessageBytes: number;

  constructor(maxInFlight = 8, maxMessageBytes = SCREEN_WIRE_MAX_PAYLOAD_BYTES) {
    this.maxInFlight = maxInFlight;
    this.maxMessageBytes = maxMessageBytes;
  }

  push(chunk: Uint8Array): Uint8Array | null {
    if (chunk.byteLength < CHUNK_HEADER_BYTES) return null;
    const dv = new DataView(chunk.buffer, chunk.byteOffset, CHUNK_HEADER_BYTES);
    if (dv.getUint32(0, true) !== CHUNK_MAGIC) {
      // 未分片的裸 ENSV 包直接透传
      return dv.getUint32(0, true) === SCREEN_WIRE_MAGIC ? chunk : null;
    }
    const msgId = dv.getUint32(4, true);
    const part = dv.getUint16(8, true);
    const total = dv.getUint16(10, true);
    if (total === 0 || part >= total) return null;
    const body = chunk.subarray(CHUNK_HEADER_BYTES);
    if (total === 1) return body;

    let entry = this.pending.get(msgId);
    if (!entry) {
      if (this.pending.size >= this.maxInFlight) {
        const oldest = this.pending.keys().next().value;
        if (oldest !== undefined) this.pending.delete(oldest);
      }
      entry = { total, received: 0, parts: new Array(total), totalBytes: 0 };
      this.pending.set(msgId, entry);
    }
    if (entry.total !== total || entry.parts[part]) return null;
    if (entry.totalBytes + body.byteLength > this.maxMessageBytes) {
      // 对端声称的消息超过线协议上限：直接丢弃，继续攒就是替对端把内存吃满
      this.pending.delete(msgId);
      return null;
    }
    entry.parts[part] = body.slice();
    entry.received += 1;
    entry.totalBytes += body.byteLength;
    if (entry.received < entry.total) return null;

    this.pending.delete(msgId);
    const assembled = new Uint8Array(entry.totalBytes);
    let off = 0;
    for (const seg of entry.parts) {
      if (!seg) return null;
      assembled.set(seg, off);
      off += seg.byteLength;
    }
    return assembled;
  }

  reset(): void {
    this.pending.clear();
  }
}

// ---------- 观看端 → 发送端 控制回传消息（DataChannel 上行，零 JSON 开销） ----------

export type NativeViewerCtrlMessage =
  | { kind: 'ack'; seq: number; renderDelayMs: number; rxKbps: number }
  | { kind: 'keyframe' }
  | { kind: 'prefer-codec'; codec: 'hevc' | 'h264' | 'h264_yuv444' };

export function encodeNativeCtrlMessage(msg: NativeViewerCtrlMessage): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(msg));
}

export function decodeNativeCtrlMessage(bytes: Uint8Array): NativeViewerCtrlMessage | null {
  try {
    const raw = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    if (raw.kind === 'keyframe') return { kind: 'keyframe' };
    if (
      raw.kind === 'ack' &&
      typeof raw.seq === 'number' &&
      typeof raw.renderDelayMs === 'number' &&
      typeof raw.rxKbps === 'number'
    ) {
      return {
        kind: 'ack',
        seq: Math.max(0, Math.floor(raw.seq)),
        renderDelayMs: Math.max(0, Math.round(raw.renderDelayMs)),
        rxKbps: Math.max(0, Math.round(raw.rxKbps)),
      };
    }
    if (
      raw.kind === 'prefer-codec' &&
      (raw.codec === 'hevc' || raw.codec === 'h264' || raw.codec === 'h264_yuv444')
    ) {
      return { kind: 'prefer-codec', codec: raw.codec };
    }
    return null;
  } catch {
    return null;
  }
}
