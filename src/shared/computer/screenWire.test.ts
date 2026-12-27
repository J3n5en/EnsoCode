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
  SCREEN_WIRE_MAX_PAYLOAD_BYTES,
  ScreenWireCodec,
  ScreenWireFlags,
  ScreenWireStreamParser,
  splitRgbaToDualNv12,
  TilePatchMode,
} from './screenWire';

function rawChunk(msgId: number, part: number, total: number, body: Uint8Array): Uint8Array {
  const frame = new Uint8Array(12 + body.byteLength);
  const dv = new DataView(frame.buffer);
  dv.setUint32(0, 0x43444e45, true);
  dv.setUint32(4, msgId, true);
  dv.setUint16(8, part, true);
  dv.setUint16(10, total, true);
  frame.set(body, 12);
  return frame;
}

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from((hex.match(/../g) ?? []).map((byte) => Number.parseInt(byte, 16)));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe('screenWire binary protocol', () => {
  // 同一份 golden 由 `native/screen-stream/src/wire.rs` 的 golden_vectors_match_ts_screen_wire 断言
  const GOLDEN_HEVC = '454e53560102010004030201000f70080d0c0b0a080000000000000140010c01';
  const GOLDEN_DUAL =
    '454e535601030000ffffffff40003000d2040000110000000600000000000001651100000001652233';

  it('decodes Rust-encoded golden frames and re-encodes them byte for byte', () => {
    const hevc = decodeScreenWirePacket(fromHex(GOLDEN_HEVC));
    expect(hevc).not.toBeNull();
    expect(hevc?.codec).toBe(ScreenWireCodec.HevcAnnexB);
    expect(hevc?.flags).toBe(ScreenWireFlags.KEYFRAME);
    expect(hevc?.seq).toBe(0x01020304);
    expect(hevc?.width).toBe(3840);
    expect(hevc?.height).toBe(2160);
    expect(hevc?.timestampMs).toBe(0x0a0b0c0d);
    expect(Array.from(hevc?.payload ?? [])).toEqual([0, 0, 0, 1, 0x40, 0x01, 0x0c, 0x01]);
    expect(hevc && toHex(encodeScreenWirePacket(hevc))).toBe(GOLDEN_HEVC);

    const dual = decodeScreenWirePacket(fromHex(GOLDEN_DUAL));
    expect(dual).not.toBeNull();
    expect(dual?.codec).toBe(ScreenWireCodec.H264Yuv444Dual);
    expect(dual?.seq).toBe(0xffffffff);
    expect(dual?.width).toBe(64);
    expect(dual?.height).toBe(48);
    expect(dual && toHex(encodeScreenWirePacket(dual))).toBe(GOLDEN_DUAL);

    const parts = dual ? decodeDualYuv444Payload(dual.payload) : null;
    expect(parts && toHex(parts.mainAnnexB)).toBe('000000016511');
    expect(parts && toHex(parts.auxAnnexB)).toBe('00000001652233');
  });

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

  it('rejects DataChannel frames that claim to be larger than the wire payload cap', () => {
    const reassembler = new MediaChunkReassembler();
    const body = new Uint8Array(4 * 1024 * 1024).fill(0x5a);
    let assembled: Uint8Array | null = null;
    // 5 × 4 MiB = 20 MiB > 16 MiB：对端只要一直发不完就永远占着这 20 MiB
    for (let part = 0; part < 5; part += 1) {
      assembled = reassembler.push(rawChunk(0x0bad, part, 5, body));
    }
    expect(assembled).toBeNull();

    // 超限的那条被丢弃，之后的正常消息仍能重组
    const ok = chunkMediaMessage(9, new Uint8Array(40_000).fill(3), 16_384);
    let full: Uint8Array | null = null;
    for (const chunk of ok) full = reassembler.push(chunk);
    expect(full?.byteLength).toBe(40_000);
  });

  it('rejects tile batches whose tiles fall outside the declared grid', () => {
    const encode = (
      tiles: Array<{ x: number; y: number; w: number; h: number }>,
      cols = 30,
      rows = 17,
      tileSize = 64
    ) =>
      encodeTilePatchBatch({
        cols,
        rows,
        tileSize,
        tiles: tiles.map((tile) => ({
          ...tile,
          mode: TilePatchMode.RawRgba,
          data: new Uint8Array(Math.max(4, tile.w * tile.h * 4)),
        })),
      });

    expect(decodeTilePatchBatch(encode([{ x: 0, y: 0, w: 64, h: 64 }]))).not.toBeNull();
    expect(decodeTilePatchBatch(encode([{ x: 1856, y: 1024, w: 64, h: 64 }]))).not.toBeNull();
    // 越界：1920 + 64 > 30 × 64
    expect(decodeTilePatchBatch(encode([{ x: 1920, y: 0, w: 64, h: 64 }]))).toBeNull();
    // 越界：1088 + 64 > 17 × 64
    expect(decodeTilePatchBatch(encode([{ x: 0, y: 1088, w: 64, h: 64 }]))).toBeNull();
    // 零尺寸块与零网格
    expect(decodeTilePatchBatch(encode([{ x: 0, y: 0, w: 0, h: 64 }]))).toBeNull();
    expect(decodeTilePatchBatch(encode([{ x: 0, y: 0, w: 64, h: 64 }], 0, 17))).toBeNull();
    expect(decodeTilePatchBatch(encode([{ x: 0, y: 0, w: 64, h: 64 }], 30, 17, 0))).toBeNull();
  });

  it('rejects truncated and over-cap ENSV frames at the 16 MiB boundary', () => {
    const header = new Uint8Array(24);
    const dv = new DataView(header.buffer);
    dv.setUint32(0, 0x56534e45, true);
    dv.setUint8(4, 1);
    dv.setUint8(5, ScreenWireCodec.H264AnnexB);
    dv.setUint32(20, SCREEN_WIRE_MAX_PAYLOAD_BYTES + 1, true);
    expect(decodeScreenWirePacket(header)).toBeNull();

    dv.setUint32(20, 1024, true);
    expect(decodeScreenWirePacket(header)).toBeNull();

    const parser = new ScreenWireStreamParser();
    const packet = encodeScreenWirePacket({
      codec: ScreenWireCodec.H264AnnexB,
      flags: 0,
      seq: 0xffffffff,
      width: 0,
      height: 0,
      timestampMs: 0xffffffff,
      payload: new Uint8Array([1, 2, 3, 4]),
    });
    const seen: number[] = [];
    for (const byte of packet.subarray(0, 24)) {
      parser.push(new Uint8Array([byte]), (pkt) => seen.push(pkt.seq));
    }
    expect(seen).toEqual([]);
    parser.push(packet.subarray(24), (pkt) => seen.push(pkt.seq));
    expect(seen).toEqual([0xffffffff]);
  });
});
