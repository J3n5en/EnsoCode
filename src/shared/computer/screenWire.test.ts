import { describe, expect, it } from 'vitest';
import {
  chunkMediaMessage,
  decodeDualYuv444Payload,
  decodeNativeCtrlMessage,
  decodeScreenWirePacket,
  decodeTilePatchBatch,
  encodeDualYuv444Payload,
  encodeNativeCtrlMessage,
  encodeScreenWirePacket,
  encodeTilePatchBatch,
  MediaChunkReassembler,
  reconstructDualYuv444Rgba,
  ScreenWireCodec,
  ScreenWireFlags,
  ScreenWireStreamParser,
  splitRgbaToDualNv12,
  TilePatchMode,
} from './screenWire';

describe('screenWire binary protocol', () => {
  it('roundtrips ENSV header and payload across codecs', () => {
    const payload = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f]);
    const raw = encodeScreenWirePacket({
      codec: ScreenWireCodec.HevcAnnexB,
      flags: ScreenWireFlags.KEYFRAME,
      seq: 42,
      width: 3840,
      height: 2160,
      timestampMs: 123456,
      payload,
    });
    const decoded = decodeScreenWirePacket(raw);
    expect(decoded).not.toBeNull();
    expect(decoded?.codec).toBe(ScreenWireCodec.HevcAnnexB);
    expect(decoded?.flags).toBe(ScreenWireFlags.KEYFRAME);
    expect(decoded?.seq).toBe(42);
    expect(decoded?.width).toBe(3840);
    expect(decoded?.height).toBe(2160);
    expect(decoded?.timestampMs).toBe(123456);
    expect(Array.from(decoded?.payload ?? [])).toEqual(Array.from(payload));
  });

  it('parses glued and split packets incrementally and recovers from leading garbage', () => {
    const p1 = encodeScreenWirePacket({
      codec: ScreenWireCodec.H264AnnexB,
      flags: ScreenWireFlags.KEYFRAME,
      seq: 1,
      width: 1920,
      height: 1080,
      timestampMs: 10,
      payload: new Uint8Array([1, 2, 3, 4, 5]),
    });
    const p2 = encodeScreenWirePacket({
      codec: ScreenWireCodec.TilePatchBatch,
      flags: 0,
      seq: 2,
      width: 1920,
      height: 1080,
      timestampMs: 26,
      payload: new Uint8Array([9, 8, 7]),
    });
    const stream = new Uint8Array(3 + p1.byteLength + p2.byteLength);
    stream.set([0xff, 0x00, 0xaa], 0);
    stream.set(p1, 3);
    stream.set(p2, 3 + p1.byteLength);

    const parser = new ScreenWireStreamParser();
    const out: number[] = [];
    for (let i = 0; i < stream.byteLength; i += 7) {
      parser.push(stream.subarray(i, Math.min(stream.byteLength, i + 7)), (pkt) => {
        out.push(pkt.seq);
      });
    }
    expect(out).toEqual([1, 2]);
  });

  it('roundtrips Dual YUV 4:4:4 payload framing and full-chroma pixel reconstruction', () => {
    const mainBit = new Uint8Array([0, 0, 0, 1, 0x65, 1, 2]);
    const auxBit = new Uint8Array([0, 0, 0, 1, 0x65, 3, 4, 5]);
    const packed = encodeDualYuv444Payload(mainBit, auxBit);
    const parts = decodeDualYuv444Payload(packed);
    expect(parts).not.toBeNull();
    expect(Array.from(parts?.mainAnnexB ?? [])).toEqual(Array.from(mainBit));
    expect(Array.from(parts?.auxAnnexB ?? [])).toEqual(Array.from(auxBit));

    // 4x2 高对比彩色单像素文字条纹：红、蓝、绿、白相邻（4:2:0 会严重串色，双路 4:4:4 必须保持每个像素独立色度）
    const rgba = new Uint8Array([
      240, 20, 20, 255, 20, 20, 240, 255, 20, 220, 20, 255, 235, 235, 235, 255, 240, 220, 20, 255,
      220, 20, 220, 255, 20, 220, 220, 255, 25, 25, 25, 255,
    ]);
    const { main, aux } = splitRgbaToDualNv12(rgba, 4, 2);
    const restored = reconstructDualYuv444Rgba(4, 2, main, aux);
    for (let i = 0; i < rgba.length; i += 1) {
      expect(Math.abs(restored[i] - rgba[i])).toBeLessThanOrEqual(6);
    }

    // Aux 丢失时平滑退回 4:2:0，不抛错且亮度仍准确
    const fallback420 = reconstructDualYuv444Rgba(4, 2, main, null);
    expect(fallback420.byteLength).toBe(rgba.byteLength);
  });

  it('roundtrips hybrid lossless TilePatchBatch with solid and raw tiles', () => {
    const encoded = encodeTilePatchBatch({
      cols: 30,
      rows: 17,
      tileSize: 64,
      tiles: [
        {
          x: 0,
          y: 0,
          w: 64,
          h: 64,
          mode: TilePatchMode.SolidRgba,
          data: new Uint8Array([30, 30, 34, 255]),
        },
        {
          x: 64,
          y: 0,
          w: 2,
          h: 2,
          mode: TilePatchMode.RawRgba,
          data: new Uint8Array(16).fill(200),
        },
      ],
    });
    const decoded = decodeTilePatchBatch(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded?.cols).toBe(30);
    expect(decoded?.tiles).toHaveLength(2);
    expect(decoded?.tiles[0]?.mode).toBe(TilePatchMode.SolidRgba);
    expect(Array.from(decoded?.tiles[0]?.data ?? [])).toEqual([30, 30, 34, 255]);
    expect(decoded?.tiles[1]?.data.byteLength).toBe(16);
  });

  it('chunks and reassembles large frames across SCTP-sized DataChannel packets', () => {
    const big = new Uint8Array(50_000);
    for (let i = 0; i < big.length; i += 1) big[i] = i & 0xff;
    const chunks = chunkMediaMessage(7, big, 16_384);
    expect(chunks.length).toBeGreaterThan(3);

    const reassembler = new MediaChunkReassembler();
    let result: Uint8Array | null = null;
    for (const c of chunks) {
      result = reassembler.push(c);
    }
    expect(result).not.toBeNull();
    expect(result?.byteLength).toBe(big.byteLength);
    expect(result?.[49_999]).toBe(big[49_999]);
  });

  it('roundtrips viewer control messages over DataChannel', () => {
    const ack = decodeNativeCtrlMessage(
      encodeNativeCtrlMessage({ kind: 'ack', seq: 19, renderDelayMs: 4, rxKbps: 18500 })
    );
    expect(ack).toEqual({ kind: 'ack', seq: 19, renderDelayMs: 4, rxKbps: 18500 });
    expect(decodeNativeCtrlMessage(encodeNativeCtrlMessage({ kind: 'keyframe' }))).toEqual({
      kind: 'keyframe',
    });
    expect(
      decodeNativeCtrlMessage(
        encodeNativeCtrlMessage({ kind: 'prefer-codec', codec: 'h264_yuv444' })
      )
    ).toEqual({ kind: 'prefer-codec', codec: 'h264_yuv444' });
  });
});
