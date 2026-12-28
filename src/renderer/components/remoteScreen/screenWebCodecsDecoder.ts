import type { RemoteScreenNativeCodec } from '@shared/computer/remoteScreen';
import {
  decodeDualYuv444Payload,
  ScreenWireCodec,
  ScreenWireFlags,
  type ScreenWirePacket,
  type Yuv420Planes,
} from '@shared/computer/screenWire';

const DESKTOP_MAX_IN_FLIGHT = 2;
const MOBILE_MAX_IN_FLIGHT = 4;

export function getMaxInFlightDecodes(): number {
  if (typeof navigator !== 'undefined' && /Android|iPhone|iPad/i.test(navigator.userAgent)) {
    return MOBILE_MAX_IN_FLIGHT;
  }
  return DESKTOP_MAX_IN_FLIGHT;
}

/** 关键帧请求自适应退避（250ms → 2s），防止弱网/中继触发 IDR 风暴；间隔 >= 3s 重置 */
export function nextKeyframeBackoffMs(prevBackoffMs: number, sinceLastRequestMs: number): number {
  if (sinceLastRequestMs < 3_000) {
    return Math.min(Math.max(prevBackoffMs, 250) * 2, 2_000);
  }
  return 250;
}

/** 将 Annex-B 字节流拆成裸 NAL 单元（不含起始码） */
export function splitAnnexBNals(annexB: Uint8Array): Uint8Array[] {
  const nals: Uint8Array[] = [];
  const starts: Array<{ start: number; dataStart: number }> = [];
  const len = annexB.byteLength;
  let i = 0;
  while (i + 3 <= len) {
    if (annexB[i] === 0 && annexB[i + 1] === 0) {
      if (annexB[i + 2] === 1) {
        starts.push({ start: i, dataStart: i + 3 });
        i += 3;
        continue;
      }
      if (i + 4 <= len && annexB[i + 2] === 0 && annexB[i + 3] === 1) {
        starts.push({ start: i, dataStart: i + 4 });
        i += 4;
        continue;
      }
    }
    i += 1;
  }
  for (let idx = 0; idx < starts.length; idx += 1) {
    const dataStart = starts[idx].dataStart;
    const end = idx + 1 < starts.length ? starts[idx + 1].start : len;
    if (end > dataStart) {
      nals.push(annexB.subarray(dataStart, end));
    }
  }
  return nals;
}

/** 将一组 NAL 封装为 4 字节大端长度前缀（AVCC/HVCC 格式，供 WebCodecs 硬件解码器使用） */
export function packLengthPrefixedNals(nals: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const nal of nals) total += 4 + nal.byteLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let off = 0;
  for (const nal of nals) {
    dv.setUint32(off, nal.byteLength >>> 0, false);
    out.set(nal, off + 4);
    off += 4 + nal.byteLength;
  }
  return out;
}

/** 从 H.264 Annex-B 关键帧构造 W3C WebCodecs 所需的 avcC description 与 codec 字符串 */
export function extractH264Description(annexB: Uint8Array): {
  codec: string;
  description: Uint8Array;
  sample: Uint8Array;
} | null {
  const nals = splitAnnexBNals(annexB);
  const spsList: Uint8Array[] = [];
  const ppsList: Uint8Array[] = [];
  const vclList: Uint8Array[] = [];
  for (const nal of nals) {
    const nalType = nal[0] & 0x1f;
    if (nalType === 7) spsList.push(nal);
    else if (nalType === 8) ppsList.push(nal);
    else if (nalType !== 9) vclList.push(nal);
  }
  const sps = spsList[0];
  const pps = ppsList[0];
  if (!sps || sps.byteLength < 4 || !pps) return null;

  const profile = sps[1];
  const compat = sps[2];
  const level = sps[3];
  const hex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
  const codec = `avc1.${hex(profile)}${hex(compat)}${hex(level)}`;

  const descLen = 7 + 2 + sps.byteLength + 1 + 2 + pps.byteLength;
  const desc = new Uint8Array(descLen);
  let off = 0;
  desc[off++] = 1; // configurationVersion
  desc[off++] = profile;
  desc[off++] = compat;
  desc[off++] = level;
  desc[off++] = 0xff; // 4-byte NALU lengthSizeMinusOne = 3
  desc[off++] = 0xe1; // 1 SPS
  desc[off++] = (sps.byteLength >> 8) & 0xff;
  desc[off++] = sps.byteLength & 0xff;
  desc.set(sps, off);
  off += sps.byteLength;
  desc[off++] = 1; // 1 PPS
  desc[off++] = (pps.byteLength >> 8) & 0xff;
  desc[off++] = pps.byteLength & 0xff;
  desc.set(pps, off);

  return {
    codec,
    description: desc,
    sample: packLengthPrefixedNals(vclList.length > 0 ? vclList : nals),
  };
}

/** 从 HEVC Annex-B 关键帧构造 W3C WebCodecs 所需的 hvcC description 与 codec 字符串 */
export function extractHevcDescription(annexB: Uint8Array): {
  codec: string;
  description: Uint8Array;
  sample: Uint8Array;
} | null {
  const nals = splitAnnexBNals(annexB);
  const vpsList: Uint8Array[] = [];
  const spsList: Uint8Array[] = [];
  const ppsList: Uint8Array[] = [];
  const vclList: Uint8Array[] = [];
  for (const nal of nals) {
    const nalType = (nal[0] >> 1) & 0x3f;
    if (nalType === 32) vpsList.push(nal);
    else if (nalType === 33) spsList.push(nal);
    else if (nalType === 34) ppsList.push(nal);
    else if (nalType !== 35) vclList.push(nal);
  }
  const vps = vpsList[0];
  const sps = spsList[0];
  const pps = ppsList[0];
  if (!vps || !sps || !pps) return null;

  const arrays: Array<{ type: number; nal: Uint8Array }> = [
    { type: 32, nal: vps },
    { type: 33, nal: sps },
    { type: 34, nal: pps },
  ];
  let total = 23;
  for (const item of arrays) total += 5 + item.nal.byteLength;
  const desc = new Uint8Array(total);
  desc[0] = 1; // configurationVersion
  desc[1] = 0x01; // general_profile_idc = Main (1)
  desc[2] = 0x60; // general_profile_compatibility_flags
  desc[12] = 120; // general_level_idc = 4.0 (120)
  desc[13] = 0xf0;
  desc[15] = 0xfc;
  desc[16] = 0xfc | 1; // chromaFormat = 4:2:0
  desc[17] = 0xf8; // bitDepthLumaMinus8 = 0
  desc[18] = 0xf8; // bitDepthChromaMinus8 = 0
  desc[21] = 0x03; // lengthSizeMinusOne = 3 (4 bytes)
  desc[22] = arrays.length;
  let off = 23;
  for (const item of arrays) {
    desc[off++] = 0x80 | item.type;
    desc[off++] = 0;
    desc[off++] = 1; // numNalus = 1
    desc[off++] = (item.nal.byteLength >> 8) & 0xff;
    desc[off++] = item.nal.byteLength & 0xff;
    desc.set(item.nal, off);
    off += item.nal.byteLength;
  }

  return {
    codec: 'hvc1.1.6.L120.90',
    description: desc,
    sample: packLengthPrefixedNals(vclList.length > 0 ? vclList : nals),
  };
}

/** 将 WebCodecs 解出的 NV12 / I420 VideoFrame 拷贝为平面字节（仅 Dual YUV 4:4:4 合成路径需要） */
export async function copyVideoFrameToYuv420(frame: VideoFrame): Promise<Yuv420Planes | null> {
  const fmt = frame.format;
  if (fmt !== 'NV12' && fmt !== 'I420') return null;
  const h = frame.codedHeight;
  const size = frame.allocationSize();
  const buf = new Uint8Array(size);
  const layout = await frame.copyTo(buf);
  if (fmt === 'I420' && layout.length >= 3) {
    return {
      y: buf.subarray(layout[0].offset, layout[0].offset + layout[0].stride * h),
      yStride: layout[0].stride,
      u: buf.subarray(layout[1].offset, layout[1].offset + layout[1].stride * (h >> 1)),
      uStride: layout[1].stride,
      v: buf.subarray(layout[2].offset, layout[2].offset + layout[2].stride * (h >> 1)),
      vStride: layout[2].stride,
      uvInterleaved: false,
    };
  }
  if (layout.length >= 2) {
    return {
      y: buf.subarray(layout[0].offset, layout[0].offset + layout[0].stride * h),
      yStride: layout[0].stride,
      u: buf.subarray(layout[1].offset, layout[1].offset + layout[1].stride * (h >> 1)),
      uStride: layout[1].stride,
      v: new Uint8Array(0),
      vStride: 0,
      uvInterleaved: true,
      vuOrder: false,
    };
  }
  return null;
}

export async function probeNativeWebCodecsSupport(): Promise<{
  supported: boolean;
  codecs: RemoteScreenNativeCodec[];
}> {
  if (typeof VideoDecoder === 'undefined' || typeof VideoDecoder.isConfigSupported !== 'function') {
    return { supported: false, codecs: [] };
  }
  const codecs: RemoteScreenNativeCodec[] = [];
  try {
    const hevc = await VideoDecoder.isConfigSupported({
      codec: 'hvc1.1.6.L120.90',
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
    });
    if (hevc.supported) codecs.push('hevc');
  } catch {}
  try {
    const h264 = await VideoDecoder.isConfigSupported({
      codec: 'avc1.640033',
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
    });
    if (h264.supported) {
      codecs.push('h264');
      codecs.push('h264_yuv444');
    }
  } catch {}
  return { supported: codecs.length > 0, codecs };
}

export interface NativeVideoDecoderCallbacks {
  onFrame(frame: VideoFrame, codecLabel: string): void;
  onDualYuv444(width: number, height: number, main: Yuv420Planes, aux: Yuv420Planes | null): void;
  onRequestKeyframe(): void;
  onCodecFallback(failed: 'hevc' | 'h264_yuv444', next: 'h264'): void;
}

interface DecoderSlot {
  decoder: VideoDecoder | null;
  configuredCodec: string | null;
  configuredDescription: Uint8Array | null;
  needsKeyframe: boolean;
}

function sameBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 浏览器端 WebCodecs 硬件解码控制器：
 * - 单路 HEVC / H.264：零拷贝把 VideoFrame 交给 WebGL2 渲染后立即 close
 * - 双路 H264Yuv444Dual：Main + Aux 双解码器按时间戳配对，Aux 缺失时无缝降回 4:2:0
 * - HEVC 硬件解码异常时在 <50ms 内通知宿主切回 H.264
 */
export class NativeVideoDecoder {
  private readonly cb: NativeVideoDecoderCallbacks;
  private readonly maxInFlight: number;
  private mainSlot: DecoderSlot = {
    decoder: null,
    configuredCodec: null,
    configuredDescription: null,
    needsKeyframe: true,
  };
  private auxSlot: DecoderSlot = {
    decoder: null,
    configuredCodec: null,
    configuredDescription: null,
    needsKeyframe: true,
  };
  private activeWireCodec: ScreenWireCodec | null = null;
  /** 会话第一次要关键帧不该被退避吞掉 */
  private lastKeyframeReqAt = Number.NEGATIVE_INFINITY;
  private keyframeBackoffMs = 250;
  private pendingMainDual = new Map<number, VideoFrame>();
  private pendingAuxDual = new Map<number, VideoFrame>();
  /** 已经硬解失败过的编码：迟到的在途帧不许把它再拉回来，避免 HEVC/H.264 反复抖动 */
  private readonly failedCodecs = new Set<'hevc' | 'h264_yuv444'>();
  private disposed = false;

  constructor(callbacks: NativeVideoDecoderCallbacks, maxInFlight = getMaxInFlightDecodes()) {
    this.cb = callbacks;
    this.maxInFlight = maxInFlight;
  }

  private requestKeyframe(): void {
    const now = performance.now();
    const elapsed = now - this.lastKeyframeReqAt;
    if (elapsed < this.keyframeBackoffMs) return;
    this.keyframeBackoffMs = nextKeyframeBackoffMs(this.keyframeBackoffMs, elapsed);
    this.lastKeyframeReqAt = now;
    this.cb.onRequestKeyframe();
  }

  private closeSlot(slot: DecoderSlot): void {
    if (slot.decoder) {
      try {
        slot.decoder.close();
      } catch {}
      slot.decoder = null;
    }
    slot.configuredCodec = null;
    slot.configuredDescription = null;
    slot.needsKeyframe = true;
  }

  private clearDualQueues(): void {
    for (const f of this.pendingMainDual.values()) f.close();
    for (const f of this.pendingAuxDual.values()) f.close();
    this.pendingMainDual.clear();
    this.pendingAuxDual.clear();
  }

  private failCodec(codec: 'hevc' | 'h264_yuv444'): void {
    this.failedCodecs.add(codec);
    this.cb.onCodecFallback(codec, 'h264');
  }

  private flushDualPair(ts: number): void {
    const main = this.pendingMainDual.get(ts);
    if (!main) return;
    const aux = this.pendingAuxDual.get(ts) ?? null;
    if (!aux && this.pendingMainDual.size < 2) return;
    this.pendingMainDual.delete(ts);
    if (aux) this.pendingAuxDual.delete(ts);
    const width = main.codedWidth;
    const height = main.codedHeight;
    void Promise.all([
      copyVideoFrameToYuv420(main),
      aux ? copyVideoFrameToYuv420(aux) : Promise.resolve(null),
    ])
      .then(([mPlanes, aPlanes]) => {
        if (!this.disposed && mPlanes) {
          this.cb.onDualYuv444(width, height, mPlanes, aPlanes);
        }
      })
      .finally(() => {
        main.close();
        aux?.close();
      });
  }

  private ensureSlot(
    slot: DecoderSlot,
    isHevc: boolean,
    annexB: Uint8Array,
    onOutput: (frame: VideoFrame) => void,
    onError: () => void
  ): Uint8Array | null {
    const extracted = isHevc ? extractHevcDescription(annexB) : extractH264Description(annexB);
    if (extracted) {
      if (
        !slot.decoder ||
        slot.decoder.state === 'closed' ||
        slot.configuredCodec !== extracted.codec ||
        !sameBytes(slot.configuredDescription, extracted.description)
      ) {
        this.closeSlot(slot);
        const decoder = new VideoDecoder({
          output: onOutput,
          error: () => {
            this.closeSlot(slot);
            onError();
          },
        });
        decoder.configure({
          codec: extracted.codec,
          description: extracted.description,
          hardwareAcceleration: 'prefer-hardware',
          optimizeForLatency: true,
        });
        slot.decoder = decoder;
        slot.configuredCodec = extracted.codec;
        slot.configuredDescription = extracted.description.slice();
      }
      return extracted.sample;
    }
    if (slot.decoder?.state !== 'configured') return null;
    return packLengthPrefixedNals(splitAnnexBNals(annexB));
  }

  decodePacket(packet: ScreenWirePacket): void {
    if (this.disposed || typeof VideoDecoder === 'undefined') return;
    if (
      packet.codec !== ScreenWireCodec.H264AnnexB &&
      packet.codec !== ScreenWireCodec.HevcAnnexB &&
      packet.codec !== ScreenWireCodec.H264Yuv444Dual
    ) {
      return;
    }
    if (
      (packet.codec === ScreenWireCodec.HevcAnnexB && this.failedCodecs.has('hevc')) ||
      (packet.codec === ScreenWireCodec.H264Yuv444Dual && this.failedCodecs.has('h264_yuv444'))
    ) {
      return;
    }

    if (this.activeWireCodec !== packet.codec) {
      this.closeSlot(this.mainSlot);
      this.closeSlot(this.auxSlot);
      this.clearDualQueues();
      this.activeWireCodec = packet.codec;
    }

    const isKey = (packet.flags & ScreenWireFlags.KEYFRAME) !== 0;
    const timestampUs = packet.timestampMs * 1000;

    if (packet.codec === ScreenWireCodec.H264Yuv444Dual) {
      const parts = decodeDualYuv444Payload(packet.payload);
      if (!parts) return;
      if (this.mainSlot.needsKeyframe && !isKey) {
        this.requestKeyframe();
        return;
      }
      if (
        this.mainSlot.decoder &&
        this.mainSlot.decoder.decodeQueueSize >= this.maxInFlight &&
        !isKey
      ) {
        this.mainSlot.needsKeyframe = true;
        this.requestKeyframe();
        return;
      }
      const mainSample = this.ensureSlot(
        this.mainSlot,
        false,
        parts.mainAnnexB,
        (frame) => {
          this.pendingMainDual.set(frame.timestamp, frame);
          this.flushDualPair(frame.timestamp);
        },
        () => this.failCodec('h264_yuv444')
      );
      const auxSample = this.ensureSlot(
        this.auxSlot,
        false,
        parts.auxAnnexB,
        (frame) => {
          this.pendingAuxDual.set(frame.timestamp, frame);
          this.flushDualPair(frame.timestamp);
        },
        () => this.closeSlot(this.auxSlot)
      );
      if (!mainSample || !this.mainSlot.decoder) {
        this.mainSlot.needsKeyframe = true;
        this.requestKeyframe();
        return;
      }
      this.mainSlot.needsKeyframe = false;
      this.mainSlot.decoder.decode(
        new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: timestampUs,
          data: mainSample,
        })
      );
      if (auxSample && this.auxSlot.decoder) {
        this.auxSlot.needsKeyframe = false;
        this.auxSlot.decoder.decode(
          new EncodedVideoChunk({
            type: isKey ? 'key' : 'delta',
            timestamp: timestampUs,
            data: auxSample,
          })
        );
      }
      return;
    }

    const isHevc = packet.codec === ScreenWireCodec.HevcAnnexB;
    const codecLabel = isHevc ? 'HEVC' : 'H264';
    if (this.mainSlot.needsKeyframe && !isKey) {
      this.requestKeyframe();
      return;
    }
    if (
      this.mainSlot.decoder &&
      this.mainSlot.decoder.decodeQueueSize >= this.maxInFlight &&
      !isKey
    ) {
      this.mainSlot.needsKeyframe = true;
      this.requestKeyframe();
      return;
    }

    const sample = this.ensureSlot(
      this.mainSlot,
      isHevc,
      packet.payload,
      (frame) => {
        if (this.disposed) {
          frame.close();
          return;
        }
        try {
          this.cb.onFrame(frame, codecLabel);
        } finally {
          frame.close();
        }
      },
      () => {
        if (isHevc) {
          this.failCodec('hevc');
        } else {
          this.requestKeyframe();
        }
      }
    );
    if (!sample || !this.mainSlot.decoder) {
      this.mainSlot.needsKeyframe = true;
      this.requestKeyframe();
      return;
    }
    this.mainSlot.needsKeyframe = false;
    this.mainSlot.decoder.decode(
      new EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: timestampUs,
        data: sample,
      })
    );
  }

  /** 前台恢复时清理后台可能被系统回收/挂起的硬件 VideoDecoder，保留已探测的 codec 回退状态，等待下一枚 IDR 立即出画 */
  resetForResume(): void {
    this.closeSlot(this.mainSlot);
    this.closeSlot(this.auxSlot);
    this.clearDualQueues();
    this.lastKeyframeReqAt = Number.NEGATIVE_INFINITY;
    this.keyframeBackoffMs = 250;
  }

  reset(): void {
    this.closeSlot(this.mainSlot);
    this.closeSlot(this.auxSlot);
    this.clearDualQueues();
    this.activeWireCodec = null;
    this.failedCodecs.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }
}
