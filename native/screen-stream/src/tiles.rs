//! 64x64 混合无损脏块检测与打包：视频动完停稳后补发无损 TilePatchBatch，纯色块走 4 字节快路径。

use flate2::write::DeflateEncoder;
use flate2::Compression;
use std::io::Write;
use std::thread;

pub const TILE_SIZE: usize = 64;
const MODE_SOLID_RGBA: u8 = 0;
const MODE_RAW_RGBA: u8 = 1;
const MODE_DEFLATE_RGBA: u8 = 2;
/// 单批最多补发的脏块数，防止 4K 整屏突变时瞬时爆带宽（大变化留给视频帧）
const MAX_TILES_PER_BATCH: usize = 48;

pub struct HybridTileTracker {
    width: usize,
    height: usize,
    cols: usize,
    rows: usize,
    hashes: Vec<u64>,
    /// 记录各块需要补发无损的剩余静止拍数：0=已无损，1..=待稳定后补发
    pending_settle: Vec<u8>,
}

impl HybridTileTracker {
    pub fn new() -> Self {
        Self {
            width: 0,
            height: 0,
            cols: 0,
            rows: 0,
            hashes: Vec::new(),
            pending_settle: Vec::new(),
        }
    }

    pub fn reset(&mut self) {
        self.width = 0;
        self.height = 0;
        self.cols = 0;
        self.rows = 0;
        self.hashes.clear();
        self.pending_settle.clear();
    }

    /// 喂入最新一帧 BGRA；返回 (是否有脏块变化, 可立即补发的无损 TilePatchBatch 载荷)。
    pub fn observe_bgra(
        &mut self,
        bgra: &[u8],
        width: usize,
        height: usize,
    ) -> (bool, Option<Vec<u8>>) {
        let cols = width.div_ceil(TILE_SIZE);
        let rows = height.div_ceil(TILE_SIZE);
        if self.width != width || self.height != height {
            self.width = width;
            self.height = height;
            self.cols = cols;
            self.rows = rows;
            self.hashes = vec![0; cols * rows];
            self.pending_settle = vec![2; cols * rows];
        }

        let mut new_hashes = vec![0u64; cols * rows];
        let workers = if rows >= 8 {
            thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1)
                .clamp(1, 8)
                .min(rows / 2)
                .max(1)
        } else {
            1
        };
        if workers <= 1 {
            for ty in 0..rows {
                let y0 = ty * TILE_SIZE;
                let th = (height - y0).min(TILE_SIZE);
                for tx in 0..cols {
                    let x0 = tx * TILE_SIZE;
                    let tw = (width - x0).min(TILE_SIZE);
                    new_hashes[ty * cols + tx] = hash_tile_bgra(bgra, width, x0, y0, tw, th);
                }
            }
        } else {
            let rows_per_chunk = rows.div_ceil(workers);
            thread::scope(|s| {
                let mut rem = new_hashes.as_mut_slice();
                let mut start_ty = 0usize;
                while start_ty < rows {
                    let count = (rows - start_ty).min(rows_per_chunk);
                    let (chunk, next) = rem.split_at_mut(count * cols);
                    rem = next;
                    let ty0 = start_ty;
                    s.spawn(move || {
                        for local_ty in 0..count {
                            let ty = ty0 + local_ty;
                            let y0 = ty * TILE_SIZE;
                            let th = (height - y0).min(TILE_SIZE);
                            for tx in 0..cols {
                                let x0 = tx * TILE_SIZE;
                                let tw = (width - x0).min(TILE_SIZE);
                                chunk[local_ty * cols + tx] =
                                    hash_tile_bgra(bgra, width, x0, y0, tw, th);
                            }
                        }
                    });
                    start_ty += count;
                }
            });
        }

        let mut any_changed = false;
        let mut ready_tiles: Vec<(usize, usize)> = Vec::new();

        for ty in 0..rows {
            for tx in 0..cols {
                let idx = ty * cols + tx;
                let h = new_hashes[idx];
                if h != self.hashes[idx] {
                    self.hashes[idx] = h;
                    self.pending_settle[idx] = 2;
                    any_changed = true;
                } else if self.pending_settle[idx] > 0 {
                    self.pending_settle[idx] -= 1;
                    if self.pending_settle[idx] == 0 {
                        ready_tiles.push((tx, ty));
                    }
                }
            }
        }

        if ready_tiles.is_empty() || ready_tiles.len() > MAX_TILES_PER_BATCH {
            // 超过批量阈值时保留给后续几拍分批无损补全，不阻塞视频帧
            if ready_tiles.len() > MAX_TILES_PER_BATCH {
                for &(tx, ty) in &ready_tiles[MAX_TILES_PER_BATCH..] {
                    self.pending_settle[ty * cols + tx] = 1;
                }
                ready_tiles.truncate(MAX_TILES_PER_BATCH);
            } else {
                return (any_changed, None);
            }
        }

        let batch = encode_tile_batch(bgra, width, height, cols, rows, &ready_tiles);
        (any_changed, Some(batch))
    }
}

fn hash_tile_bgra(
    bgra: &[u8],
    stride_px: usize,
    x0: usize,
    y0: usize,
    tw: usize,
    th: usize,
) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for y in y0..(y0 + th) {
        let row_start = (y * stride_px + x0) * 4;
        let row_bytes = &bgra[row_start..row_start + tw * 4];
        let (chunks, tail) = row_bytes.as_chunks::<8>();
        for chunk in chunks {
            let v = u64::from_le_bytes(*chunk);
            hash ^= v;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        for &b in tail {
            hash ^= b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
    }
    hash
}

fn encode_tile_batch(
    bgra: &[u8],
    width: usize,
    height: usize,
    cols: usize,
    rows: usize,
    coords: &[(usize, usize)],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + coords.len() * 256);
    out.extend_from_slice(&(cols as u16).to_le_bytes());
    out.extend_from_slice(&(rows as u16).to_le_bytes());
    out.extend_from_slice(&(TILE_SIZE as u16).to_le_bytes());
    out.extend_from_slice(&(coords.len() as u16).to_le_bytes());

    let mut rgba_scratch = Vec::with_capacity(TILE_SIZE * TILE_SIZE * 4);
    for &(tx, ty) in coords {
        let x0 = tx * TILE_SIZE;
        let y0 = ty * TILE_SIZE;
        let tw = (width - x0).min(TILE_SIZE);
        let th = (height - y0).min(TILE_SIZE);

        rgba_scratch.clear();
        let first_off = (y0 * width + x0) * 4;
        let first = [
            bgra[first_off + 2],
            bgra[first_off + 1],
            bgra[first_off],
            255u8,
        ];
        let mut solid = true;

        for y in y0..(y0 + th) {
            let row_off = (y * width + x0) * 4;
            for x in 0..tw {
                let off = row_off + x * 4;
                let r = bgra[off + 2];
                let g = bgra[off + 1];
                let b = bgra[off];
                if solid && (r != first[0] || g != first[1] || b != first[2]) {
                    solid = false;
                }
                rgba_scratch.extend_from_slice(&[r, g, b, 255]);
            }
        }

        out.extend_from_slice(&(x0 as u16).to_le_bytes());
        out.extend_from_slice(&(y0 as u16).to_le_bytes());
        out.extend_from_slice(&(tw as u16).to_le_bytes());
        out.extend_from_slice(&(th as u16).to_le_bytes());

        if solid {
            out.push(MODE_SOLID_RGBA);
            out.extend_from_slice(&4u32.to_le_bytes());
            out.extend_from_slice(&first);
        } else {
            let mut enc = DeflateEncoder::new(Vec::new(), Compression::fast());
            let compressed = enc.write_all(&rgba_scratch).and_then(|_| enc.finish()).ok();
            if let Some(deflated) = compressed.filter(|c| c.len() < rgba_scratch.len()) {
                out.push(MODE_DEFLATE_RGBA);
                out.extend_from_slice(&(deflated.len() as u32).to_le_bytes());
                out.extend_from_slice(&deflated);
            } else {
                out.push(MODE_RAW_RGBA);
                out.extend_from_slice(&(rgba_scratch.len() as u32).to_le_bytes());
                out.extend_from_slice(&rgba_scratch);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emits_solid_tile_patch_after_motion_settles() {
        let mut tracker = HybridTileTracker::new();
        let mut bgra = vec![0u8; 128 * 64 * 4];
        let (pixels, _) = bgra.as_chunks_mut::<4>();
        for px in pixels {
            px.copy_from_slice(&[34, 30, 30, 255]); // BGR(34,30,30) -> RGB(30,30,34)
        }
        // 第一拍：全屏变更
        let (changed, patch) = tracker.observe_bgra(&bgra, 128, 64);
        assert!(changed);
        assert!(patch.is_none());
        // 第二拍：静止计数 2 -> 1
        let (changed, patch) = tracker.observe_bgra(&bgra, 128, 64);
        assert!(!changed);
        assert!(patch.is_none());
        // 第三拍：静止计数 1 -> 0，产出 2 块纯色 TilePatchBatch
        let (changed, patch) = tracker.observe_bgra(&bgra, 128, 64);
        assert!(!changed);
        let bytes = patch.expect("expected lossless tile batch after settle");
        assert_eq!(u16::from_le_bytes(bytes[0..2].try_into().unwrap()), 2);
        assert_eq!(u16::from_le_bytes(bytes[2..4].try_into().unwrap()), 1);
        assert_eq!(u16::from_le_bytes(bytes[6..8].try_into().unwrap()), 2);
        // 第一个 tile 为 SolidRgba，RGBA = [30, 30, 34, 255]
        assert_eq!(bytes[8 + 8], MODE_SOLID_RGBA);
        assert_eq!(&bytes[8 + 13..8 + 17], &[30, 30, 34, 255]);
    }
}
