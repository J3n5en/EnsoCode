//! 不碰系统调用的部分，在任何平台上都能 `cargo test`。

pub mod cli;
pub mod core;
pub mod gate;
pub mod image;
pub mod keys;
pub mod limiter;
pub mod protocol;

/// 随机输入测试用；固定种子，失败能重现
#[cfg(test)]
pub struct Random(pub u64);

#[cfg(test)]
impl Random {
    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    pub fn below(&mut self, n: u32) -> u32 {
        (self.next() >> 32) as u32 % n
    }
}
