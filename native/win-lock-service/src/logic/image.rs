//! 屏幕像素缩小并压成 JPEG。

use jpeg_encoder::{ColorType, Encoder};

pub struct Screen<'a> {
    pub width: usize,
    pub height: usize,
    /// 每行字节数，可能比 `width * 4` 多
    pub pitch: usize,
    pub bgra: &'a [u8],
}

#[derive(Clone, PartialEq, Eq)]
pub struct Picture {
    pub width: u16,
    pub height: u16,
    pub bgr: Vec<u8>,
}

/// 等比缩到上限以内，不放大
fn fit(width: usize, height: usize, max_width: usize, max_height: usize) -> (usize, usize) {
    let (mut w, mut h) = (width, height);
    if w > max_width {
        (w, h) = (max_width, height * max_width / width);
    }
    if h > max_height {
        (w, h) = (width * max_height / height, max_height);
    }
    (w.max(1), h.max(1))
}

pub fn shrink(screen: &Screen, max_width: u16, max_height: u16) -> Option<Picture> {
    let row = screen.width.checked_mul(4)?;
    let needed = screen
        .pitch
        .checked_mul(screen.height.checked_sub(1)?)?
        .checked_add(row)?;
    if screen.width == 0 || screen.pitch < row || screen.bgra.len() < needed {
        return None;
    }
    let (w, h) = fit(
        screen.width,
        screen.height,
        max_width as usize,
        max_height as usize,
    );
    let span = |i: usize, from: usize, to: usize| {
        let start = i * from / to;
        start..((i + 1) * from / to).max(start + 1)
    };
    let columns: Vec<_> = (0..w).map(|x| span(x, screen.width, w)).collect();
    let mut bgr = Vec::with_capacity(w * h * 3);
    let mut sums = vec![[0u32; 3]; w];
    for y in 0..h {
        let rows = span(y, screen.height, h);
        sums.fill([0; 3]);
        for sy in rows.clone() {
            let line = &screen.bgra[sy * screen.pitch..][..row];
            for (sum, xs) in sums.iter_mut().zip(&columns) {
                for px in line[xs.start * 4..xs.end * 4].as_chunks::<4>().0 {
                    sum[0] += px[0] as u32;
                    sum[1] += px[1] as u32;
                    sum[2] += px[2] as u32;
                }
            }
        }
        for (sum, xs) in sums.iter().zip(&columns) {
            let n = (rows.len() * xs.len()) as u32;
            bgr.extend(sum.map(|c| ((c + n / 2) / n) as u8));
        }
    }
    Some(Picture {
        width: w as u16,
        height: h as u16,
        bgr,
    })
}

impl Picture {
    pub fn is_black(&self) -> bool {
        self.bgr.iter().all(|&c| c <= 8)
    }

    pub fn jpeg(&self, quality: u8) -> Option<Vec<u8>> {
        let mut out = Vec::new();
        Encoder::new(&mut out, quality)
            .encode(&self.bgr, self.width, self.height, ColorType::Bgr)
            .ok()?;
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(width: usize, height: usize, pitch: usize, bgra: &[u8]) -> Screen<'_> {
        Screen {
            width,
            height,
            pitch,
            bgra,
        }
    }

    #[test]
    fn four_k_fits_the_limit_and_keeps_its_shape() {
        assert_eq!(fit(3840, 2160, 1920, 1200), (1920, 1080));
        assert_eq!(fit(2160, 3840, 1920, 1200), (675, 1200));
        assert_eq!(fit(1280, 720, 1920, 1200), (1280, 720));
        assert_eq!(fit(5000, 1, 320, 240), (320, 1));
    }

    #[test]
    fn averages_neighbours_and_skips_row_padding() {
        #[rustfmt::skip]
        let bgra = [
            0, 0, 0, 255,  100, 0, 0, 255,  9, 9, 9, 9,
            0, 200, 0, 255,  100, 200, 40, 255,
        ];
        let small = shrink(&screen(2, 2, 12, &bgra), 1, 1).unwrap();
        assert_eq!(
            (small.width, small.height, small.bgr),
            (1, 1, vec![50, 100, 10])
        );
        let same = shrink(&screen(2, 2, 12, &bgra), 100, 100).unwrap();
        assert_eq!(same.bgr, [0, 0, 0, 100, 0, 0, 0, 200, 0, 100, 200, 40]);
    }

    #[test]
    fn uneven_scaling_uses_every_source_row_once() {
        let bgra = vec![77u8; 7 * 5 * 4];
        let p = shrink(&screen(7, 5, 28, &bgra), 3, 3).unwrap();
        assert_eq!((p.width, p.height), (3, 2));
        assert!(p.bgr.iter().all(|&c| c == 77));
    }

    #[test]
    fn refuses_buffers_that_do_not_match_their_size() {
        assert!(shrink(&screen(0, 1, 0, &[]), 10, 10).is_none());
        assert!(shrink(&screen(1, 0, 4, &[]), 10, 10).is_none());
        assert!(shrink(&screen(2, 2, 4, &[0; 16]), 10, 10).is_none());
        assert!(shrink(&screen(2, 2, 8, &[0; 15]), 10, 10).is_none());
    }

    #[test]
    fn jpeg_is_a_real_jpeg_and_black_is_recognised() {
        let black = shrink(&screen(16, 16, 64, &[0; 1024]), 16, 16).unwrap();
        assert!(black.is_black());
        let jpeg = black.jpeg(80).unwrap();
        assert!(jpeg.starts_with(&[0xff, 0xd8]) && jpeg.ends_with(&[0xff, 0xd9]));
        let mut one_dot = vec![0; 1024];
        one_dot[0] = 255;
        assert!(!shrink(&screen(16, 16, 64, &one_dot), 16, 16)
            .unwrap()
            .is_black());
    }
}
