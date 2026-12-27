//! ENSV v1 二进制帧封包，与 `src/shared/computer/screenWire.ts` 字节级对齐。

pub const SCREEN_WIRE_MAGIC: u32 = 0x5653_4E45; // "ENSV" LE
pub const SCREEN_WIRE_VERSION: u8 = 1;
pub const SCREEN_WIRE_HEADER_BYTES: usize = 24;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WireCodec {
    H264AnnexB = 1,
    HevcAnnexB = 2,
    H264Yuv444Dual = 3,
    TilePatchBatch = 4,
}

pub const FLAG_KEYFRAME: u8 = 1 << 0;
#[allow(dead_code)]
pub const FLAG_HYBRID_MASK: u8 = 1 << 1;
#[allow(dead_code)]
pub const FLAG_FULL_RANGE: u8 = 1 << 2;

pub fn encode_wire_packet(
    codec: WireCodec,
    flags: u8,
    seq: u32,
    width: u16,
    height: u16,
    timestamp_ms: u32,
    payload: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(SCREEN_WIRE_HEADER_BYTES + payload.len());
    out.extend_from_slice(&SCREEN_WIRE_MAGIC.to_le_bytes());
    out.push(SCREEN_WIRE_VERSION);
    out.push(codec as u8);
    out.push(flags);
    out.push(0);
    out.extend_from_slice(&seq.to_le_bytes());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&timestamp_ms.to_le_bytes());
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn encode_dual_yuv444_payload(main_annex_b: &[u8], aux_annex_b: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + main_annex_b.len() + aux_annex_b.len());
    out.extend_from_slice(&(main_annex_b.len() as u32).to_le_bytes());
    out.extend_from_slice(main_annex_b);
    out.extend_from_slice(aux_annex_b);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// 跨语言契约：这两组 golden 由 TS 侧 `screenWire.test.ts` 解码并回编码断言，
    /// 任何一侧改动 24 字节头布局都会有一边红。
    #[test]
    fn golden_vectors_match_ts_screen_wire() {
        let hevc = encode_wire_packet(
            WireCodec::HevcAnnexB,
            FLAG_KEYFRAME,
            0x0102_0304,
            3840,
            2160,
            0x0a0b_0c0d,
            &[0, 0, 0, 1, 0x40, 0x01, 0x0c, 0x01],
        );
        assert_eq!(
            hex(&hevc),
            "454e53560102010004030201000f70080d0c0b0a080000000000000140010c01"
        );

        let dual_payload =
            encode_dual_yuv444_payload(&[0, 0, 0, 1, 0x65, 0x11], &[0, 0, 0, 1, 0x65, 0x22, 0x33]);
        let dual = encode_wire_packet(
            WireCodec::H264Yuv444Dual,
            0,
            0xffff_ffff,
            64,
            48,
            1234,
            &dual_payload,
        );
        assert_eq!(
            hex(&dual),
            "454e535601030000ffffffff40003000d2040000110000000600000000000001651100000001652233"
        );
    }

    #[test]
    fn wire_header_matches_ts_layout() {
        let payload = [0u8, 0, 0, 1, 0x67, 0x42];
        let pkt = encode_wire_packet(
            WireCodec::HevcAnnexB,
            FLAG_KEYFRAME,
            9,
            3840,
            2160,
            1234,
            &payload,
        );
        assert_eq!(pkt.len(), SCREEN_WIRE_HEADER_BYTES + payload.len());
        assert_eq!(&pkt[0..4], b"ENSV");
        assert_eq!(pkt[4], 1);
        assert_eq!(pkt[5], WireCodec::HevcAnnexB as u8);
        assert_eq!(pkt[6], FLAG_KEYFRAME);
        assert_eq!(u32::from_le_bytes(pkt[8..12].try_into().unwrap()), 9);
        assert_eq!(u16::from_le_bytes(pkt[12..14].try_into().unwrap()), 3840);
        assert_eq!(u16::from_le_bytes(pkt[14..16].try_into().unwrap()), 2160);
        assert_eq!(u32::from_le_bytes(pkt[16..20].try_into().unwrap()), 1234);
        assert_eq!(u32::from_le_bytes(pkt[20..24].try_into().unwrap()), 6);
        assert_eq!(&pkt[24..], &payload);
    }

    #[test]
    fn dual_yuv444_payload_prefixes_main_length() {
        let packed = encode_dual_yuv444_payload(&[1, 2, 3], &[4, 5]);
        assert_eq!(u32::from_le_bytes(packed[0..4].try_into().unwrap()), 3);
        assert_eq!(&packed[4..7], &[1, 2, 3]);
        assert_eq!(&packed[7..9], &[4, 5]);
    }
}
