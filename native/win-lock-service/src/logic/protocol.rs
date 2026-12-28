//! 管道上的消息：`u32 长度（小端）| u8 类型 | 内容`。对面可能是任何同用户程序，
//! 所以收进来的每个字段都在这里查完，后面的代码不再怀疑它。

use super::keys::{Key, Mods};

/// 与 `src/main/services/computer/winLock/protocol.ts` 一起改；不一致时 EnsoCode 退回锁屏提示。
/// 修安全问题时也要加一：已装好的旧服务不会自己更新，只有版本不合才会提示重装
pub const PROTOCOL: u16 = 4;

pub const MAX_COMMAND: usize = 32;
pub const MAX_FRAME: usize = 8 * 1024 * 1024;
/// 仅放行标准鼠标事件标志，拒绝任意未定义标志位
pub const ALLOWED_MOUSE_FLAGS: u32 = 0x0001
    | 0x0002
    | 0x0004
    | 0x0008
    | 0x0010
    | 0x0020
    | 0x0040
    | 0x0800
    | 0x1000
    | 0x4000
    | 0x8000;
/// 仅放行 EXTENDEDKEY | KEYUP | UNICODE
pub const ALLOWED_KEY_FLAGS: u32 = 0x0001 | 0x0002 | 0x0004;
pub const MAX_WHEEL_DELTA: i32 = 2_400;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamOptions {
    pub max_width: u16,
    pub max_height: u16,
    pub quality: u8,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Hello {
        protocol: u16,
    },
    Start(StreamOptions),
    Stop,
    Key {
        id: u32,
        key: Key,
    },
    /// 仅解锁后的 Default 桌面管理员窗口控制用（绝不进入 Winlogon/UAC 安全桌面）
    DesktopMouse {
        id: u32,
        x: i32,
        y: i32,
        flags: u32,
        data: i32,
    },
    DesktopKey {
        id: u32,
        vk: u16,
        scan: u16,
        flags: u32,
    },
    /// 解锁状态下切入 Windows UAC 安全桌面（winsta0\Winlogon）时拉起采集与注入
    StartSecureDesktop(StreamOptions),
    StopSecureDesktop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum HelloStatus {
    Ready = 0,
    /// 连上来的不是安装时登记的那个 EnsoCode，
    Refused = 1,
    /// 现在屏幕前的不是连接者的会话，比如在用远程桌面，或切到了别的用户
    Away = 2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum KeyOutcome {
    Sent = 0,
    Dropped = 1,
    Limited = 2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Unavailable {
    NotLocked = 0,
    Capture = 1,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Hello {
        protocol: u16,
        status: HelloStatus,
    },
    Frame {
        width: u16,
        height: u16,
        jpeg: Vec<u8>,
    },
    KeyResult {
        id: u32,
        outcome: KeyOutcome,
        remaining: u8,
        retry_after_ms: u32,
    },
    Unavailable(Unavailable),
    /// 只在 worker 与服务之间用
    KeyDone {
        id: u32,
        sent: bool,
    },
    /// 解锁桌面高权限鼠键注入结果（desktop-worker / secure-desktop-worker → 服务 → EnsoCode）
    DesktopInputDone {
        id: u32,
        sent: bool,
    },
    /// 安全桌面（UAC）已退出或当前未处于安全桌面
    SecureDesktopInactive,
}

fn message(kind: u8, parts: &[&[u8]]) -> Vec<u8> {
    let len = 1 + parts.iter().map(|p| p.len()).sum::<usize>();
    let mut out = Vec::with_capacity(4 + len);
    out.extend_from_slice(&(len as u32).to_le_bytes());
    out.push(kind);
    for part in parts {
        out.extend_from_slice(part);
    }
    out
}

struct Fields<'a>(&'a [u8]);

impl Fields<'_> {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let (head, rest) = self.0.split_first_chunk::<N>()?;
        self.0 = rest;
        Some(*head)
    }
    fn u8(&mut self) -> Option<u8> {
        self.take::<1>().map(|b| b[0])
    }
    fn u16(&mut self) -> Option<u16> {
        self.take().map(u16::from_le_bytes)
    }
    fn u32(&mut self) -> Option<u32> {
        self.take().map(u32::from_le_bytes)
    }
    fn i32(&mut self) -> Option<i32> {
        self.take().map(i32::from_le_bytes)
    }
    fn end<T>(self, value: T) -> Option<T> {
        self.0.is_empty().then_some(value)
    }
}

impl Command {
    pub fn encode(self) -> Vec<u8> {
        match self {
            Self::Hello { protocol } => message(1, &[&protocol.to_le_bytes()]),
            Self::Start(o) => message(
                2,
                &[
                    &o.max_width.to_le_bytes(),
                    &o.max_height.to_le_bytes(),
                    &[o.quality],
                ],
            ),
            Self::Stop => message(3, &[]),
            Self::Key { id, key } => {
                let (kind, mods, value) = match key {
                    Key::Char(c) => (0u8, 0u8, c as u32),
                    Key::Vk { vk, mods } => (1, mods.bits(), vk as u32),
                };
                message(4, &[&id.to_le_bytes(), &[kind, mods], &value.to_le_bytes()])
            }
            Self::DesktopMouse {
                id,
                x,
                y,
                flags,
                data,
            } => message(
                5,
                &[
                    &id.to_le_bytes(),
                    &x.to_le_bytes(),
                    &y.to_le_bytes(),
                    &flags.to_le_bytes(),
                    &data.to_le_bytes(),
                ],
            ),
            Self::DesktopKey {
                id,
                vk,
                scan,
                flags,
            } => message(
                6,
                &[
                    &id.to_le_bytes(),
                    &vk.to_le_bytes(),
                    &scan.to_le_bytes(),
                    &flags.to_le_bytes(),
                ],
            ),
            Self::StartSecureDesktop(o) => message(
                7,
                &[
                    &o.max_width.to_le_bytes(),
                    &o.max_height.to_le_bytes(),
                    &[o.quality],
                ],
            ),
            Self::StopSecureDesktop => message(8, &[]),
        }
    }

    /// `body` 不含长度前缀
    pub fn decode(body: &[u8]) -> Option<Self> {
        let mut f = Fields(body);
        match f.u8()? {
            1 => {
                let protocol = f.u16()?;
                f.end(Self::Hello { protocol })
            }
            2 => {
                let options = StreamOptions {
                    max_width: f.u16()?,
                    max_height: f.u16()?,
                    quality: f.u8()?,
                };
                let sane = (320..=3840).contains(&options.max_width)
                    && (240..=3840).contains(&options.max_height)
                    && (20..=95).contains(&options.quality);
                f.end(Self::Start(options)).filter(|_| sane)
            }
            3 => f.end(Self::Stop),
            4 => {
                let id = f.u32()?;
                let kind = f.u8()?;
                let mods = Mods::from_bits(f.u8()?)?;
                let value = f.u32()?;
                let key = match kind {
                    0 if mods == Mods::default() => Key::char(value)?,
                    1 => Key::vk(value, mods)?,
                    _ => return None,
                };
                f.end(Self::Key { id, key })
            }
            5 => {
                let id = f.u32()?;
                let x = f.i32()?;
                let y = f.i32()?;
                let flags = f.u32()?;
                let data = f.i32()?;
                let valid = (flags & !ALLOWED_MOUSE_FLAGS) == 0
                    && (-MAX_WHEEL_DELTA..=MAX_WHEEL_DELTA).contains(&data);
                f.end(Self::DesktopMouse {
                    id,
                    x,
                    y,
                    flags,
                    data,
                })
                .filter(|_| valid)
            }
            6 => {
                let id = f.u32()?;
                let vk = f.u16()?;
                let scan = f.u16()?;
                let flags = f.u32()?;
                let valid = (flags & !ALLOWED_KEY_FLAGS) == 0;
                f.end(Self::DesktopKey {
                    id,
                    vk,
                    scan,
                    flags,
                })
                .filter(|_| valid)
            }
            7 => {
                let options = StreamOptions {
                    max_width: f.u16()?,
                    max_height: f.u16()?,
                    quality: f.u8()?,
                };
                let sane = (320..=3840).contains(&options.max_width)
                    && (240..=3840).contains(&options.max_height)
                    && (20..=95).contains(&options.quality);
                f.end(Self::StartSecureDesktop(options)).filter(|_| sane)
            }
            8 => f.end(Self::StopSecureDesktop),
            _ => None,
        }
    }
}

impl Event {
    pub fn encode(&self) -> Vec<u8> {
        match self {
            Self::Hello { protocol, status } => {
                message(0x81, &[&protocol.to_le_bytes(), &[*status as u8]])
            }
            Self::Frame {
                width,
                height,
                jpeg,
            } => message(0x82, &[&width.to_le_bytes(), &height.to_le_bytes(), jpeg]),
            Self::KeyResult {
                id,
                outcome,
                remaining,
                retry_after_ms,
            } => message(
                0x83,
                &[
                    &id.to_le_bytes(),
                    &[*outcome as u8, *remaining],
                    &retry_after_ms.to_le_bytes(),
                ],
            ),
            Self::Unavailable(reason) => message(0x84, &[&[*reason as u8]]),
            Self::KeyDone { id, sent } => message(0x85, &[&id.to_le_bytes(), &[*sent as u8]]),
            Self::DesktopInputDone { id, sent } => {
                message(0x86, &[&id.to_le_bytes(), &[*sent as u8]])
            }
            Self::SecureDesktopInactive => message(0x87, &[]),
        }
    }

    /// 服务只从 worker 收这四种
    pub fn decode_from_worker(body: &[u8]) -> Option<Self> {
        let mut f = Fields(body);
        match f.u8()? {
            0x82 => Some(Self::Frame {
                width: f.u16()?,
                height: f.u16()?,
                jpeg: f.0.to_vec(),
            }),
            0x85 => {
                let id = f.u32()?;
                let sent = f.u8()? == 1;
                f.end(Self::KeyDone { id, sent })
            }
            0x86 => {
                let id = f.u32()?;
                let sent = f.u8()? == 1;
                f.end(Self::DesktopInputDone { id, sent })
            }
            0x87 => f.end(Self::SecureDesktopInactive),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(bytes: &[u8]) -> &[u8] {
        let len = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
        assert_eq!(len, bytes.len() - 4);
        &bytes[4..]
    }

    /// 与 protocol.test.ts 里的同一组字节：两边各自写死，改一边另一边就红
    #[test]
    fn bytes_match_the_typescript_side() {
        let hex = |v: Vec<u8>| v.iter().map(|b| format!("{b:02x}")).collect::<String>();
        assert_eq!(
            hex(Command::Hello { protocol: 4 }.encode()),
            "03000000010400"
        );
        let start = Command::Start(StreamOptions {
            max_width: 1920,
            max_height: 1200,
            quality: 82,
        });
        assert_eq!(hex(start.encode()), "06000000028007b00452");
        assert_eq!(hex(Command::Stop.encode()), "0100000003");
        let a = Command::Key {
            id: 7,
            key: Key::Char('A'),
        };
        assert_eq!(hex(a.encode()), "0b0000000407000000000041000000");
        let ctrl_a = Command::Key {
            id: 8,
            key: Key::vk(0x41, Mods::from_bits(2).unwrap()).unwrap(),
        };
        assert_eq!(hex(ctrl_a.encode()), "0b0000000408000000010241000000");
        let hello = Event::Hello {
            protocol: 4,
            status: HelloStatus::Refused,
        };
        assert_eq!(hex(hello.encode()), "0400000081040001");
        let frame = Event::Frame {
            width: 2,
            height: 1,
            jpeg: vec![0xff, 0xd8],
        };
        assert_eq!(hex(frame.encode()), "070000008202000100ffd8");
        let result = Event::KeyResult {
            id: 7,
            outcome: KeyOutcome::Limited,
            remaining: 0,
            retry_after_ms: 300_000,
        };
        assert_eq!(hex(result.encode()), "0b00000083070000000200e0930400");
        assert_eq!(
            hex(Event::Unavailable(Unavailable::Capture).encode()),
            "020000008401"
        );
        assert_eq!(
            hex(Command::DesktopMouse {
                id: 9,
                x: 640,
                y: 360,
                flags: 0x0002,
                data: 0,
            }
            .encode()),
            "15000000050900000080020000680100000200000000000000"
        );
        assert_eq!(
            hex(Command::DesktopKey {
                id: 10,
                vk: 0x41,
                scan: 0x1e,
                flags: 0,
            }
            .encode()),
            "0d000000060a00000041001e0000000000"
        );
        assert_eq!(
            hex(Event::DesktopInputDone { id: 9, sent: true }.encode()),
            "06000000860900000001"
        );
        assert_eq!(
            hex(Command::StartSecureDesktop(StreamOptions {
                max_width: 1920,
                max_height: 1200,
                quality: 82,
            })
            .encode()),
            "06000000078007b00452"
        );
        assert_eq!(hex(Command::StopSecureDesktop.encode()), "0100000008");
        assert_eq!(hex(Event::SecureDesktopInactive.encode()), "0100000087");
    }

    #[test]
    fn commands_and_worker_events_survive_the_trip() {
        let options = StreamOptions {
            max_width: 320,
            max_height: 3840,
            quality: 95,
        };
        for c in [
            Command::Hello { protocol: 9 },
            Command::Start(options),
            Command::Stop,
            Command::Key {
                id: u32::MAX,
                key: Key::Char('中'),
            },
            Command::Key {
                id: 0,
                key: Key::vk(0x0d, Mods::default()).unwrap(),
            },
            Command::DesktopMouse {
                id: 42,
                x: -100,
                y: 1200,
                flags: 0x0800,
                data: -120,
            },
            Command::DesktopKey {
                id: 43,
                vk: 0,
                scan: 0x4e2d,
                flags: 0x0004,
            },
            Command::StartSecureDesktop(options),
            Command::StopSecureDesktop,
        ] {
            assert!(Command::decode(body(&c.encode())) == Some(c));
        }
        for e in [
            Event::Frame {
                width: 1,
                height: 2,
                jpeg: vec![1, 2, 3],
            },
            Event::KeyDone { id: 5, sent: true },
            Event::DesktopInputDone { id: 6, sent: true },
            Event::SecureDesktopInactive,
        ] {
            assert_eq!(Event::decode_from_worker(body(&e.encode())), Some(e));
        }
    }

    #[test]
    fn rejects_everything_outside_the_small_set_of_commands() {
        let start = |w: u16, h: u16, q: u8| {
            let mut v = vec![2];
            v.extend(w.to_le_bytes());
            v.extend(h.to_le_bytes());
            v.push(q);
            v
        };
        let key = |kind: u8, mods: u8, value: u32| {
            let mut v = vec![4, 0, 0, 0, 0, kind, mods];
            v.extend(value.to_le_bytes());
            v
        };
        let mut trailing = key(0, 0, 65);
        trailing.push(66); // 一条消息里塞第二个字符
        for bad in [
            vec![],
            vec![0],
            vec![5],
            vec![1, 1],
            vec![3, 0],
            start(319, 1200, 82),
            start(1920, 3841, 82),
            start(1920, 1200, 96),
            key(0, 1, 65),
            key(2, 0, 65),
            key(1, 8, 65),
            key(1, 0, 0x5b),
            key(0, 0, 13),
            trailing,
            Event::KeyDone { id: 1, sent: true }.encode()[4..].to_vec(),
        ] {
            assert!(Command::decode(&bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn there_are_exactly_eight_commands() {
        let bodies: Vec<Vec<u8>> = (0..MAX_COMMAND)
            .flat_map(|len| [0u8, 1, 80].map(|fill| vec![fill; len]))
            .collect();
        for kind in (0..=255u8).filter(|k| !(1..=8).contains(k)) {
            for body in &bodies {
                let bytes = [&[kind], body.as_slice()].concat();
                assert!(Command::decode(&bytes).is_none(), "type {kind:#x}");
            }
        }
    }

    #[test]
    fn random_bytes_never_panic_and_never_smuggle_anything_through() {
        let mut random = crate::logic::Random(0x1234_5678_9abc_def1);
        let mut accepted = 0;
        for _ in 0..300_000 {
            let len = random.below(MAX_COMMAND as u32 + 1) as usize;
            let mut bytes: Vec<u8> = (0..len).map(|_| random.next() as u8).collect();
            // 一半的样本给合法类型，好走到后面的字段检查
            if len > 0 && random.below(2) == 0 {
                bytes[0] = 1 + random.below(8) as u8;
            }
            let _ = Event::decode_from_worker(&bytes);
            if let Some(command) = Command::decode(&bytes) {
                accepted += 1;
                assert!(command.encode()[4..] == bytes[..], "read back differently");
            }
        }
        assert!(accepted > 100);
    }

    #[test]
    fn commands_fit_the_read_limit() {
        let longest = Command::DesktopMouse {
            id: 1,
            x: 100,
            y: 200,
            flags: 1,
            data: 0,
        };
        assert!(longest.encode().len() - 4 <= MAX_COMMAND);
    }
}
