//! 一次按键：手机按什么就发什么。这里只决定「允许哪些键」和「怎么拼成 SendInput 的事件」。

pub const VK_BACK: u16 = 0x08;
pub const VK_TAB: u16 = 0x09;
pub const VK_RETURN: u16 = 0x0d;
pub const VK_SHIFT: u16 = 0x10;
pub const VK_CONTROL: u16 = 0x11;
pub const VK_MENU: u16 = 0x12;
pub const VK_ESCAPE: u16 = 0x1b;
pub const VK_SPACE: u16 = 0x20;
pub const VK_DELETE: u16 = 0x2e;

pub const FLAG_EXTENDED: u32 = 0x1;
pub const FLAG_UP: u32 = 0x2;
pub const FLAG_UNICODE: u32 = 0x4;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub struct Mods {
    pub shift: bool,
    pub ctrl: bool,
    pub alt: bool,
}

impl Mods {
    pub fn from_bits(bits: u8) -> Option<Self> {
        (bits & !0b111 == 0).then_some(Self {
            shift: bits & 1 != 0,
            ctrl: bits & 2 != 0,
            alt: bits & 4 != 0,
        })
    }

    pub fn bits(self) -> u8 {
        self.shift as u8 | (self.ctrl as u8) << 1 | (self.alt as u8) << 2
    }
}

/// 不派生 Debug：按键内容不许进日志。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Key {
    Char(char),
    Vk { vk: u16, mods: Mods },
}

impl Key {
    pub fn char(code: u32) -> Option<Self> {
        let c = char::from_u32(code)?;
        (!c.is_control()).then_some(Self::Char(c))
    }

    /// 没有 Win 键：锁屏上的 Win 组合键会以 SYSTEM 打开辅助功能程序。也不放行 Ctrl+Alt+Del。
    pub fn vk(vk: u32, mods: Mods) -> Option<Self> {
        let vk = u16::try_from(vk).ok()?;
        let allowed = matches!(vk,
            VK_BACK | VK_TAB | VK_RETURN | VK_ESCAPE | VK_SPACE | VK_DELETE
            | 0x21..=0x28 // PageUp、PageDown、End、Home、方向键
            | 0x30..=0x39 | 0x41..=0x5a // 数字、字母
            | 0xba..=0xc0 | 0xdb..=0xde // 标点
        );
        let secure_attention = vk == VK_DELETE && mods.ctrl && mods.alt;
        (allowed && !secure_attention).then_some(Self::Vk { vk, mods })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KeyEvent {
    pub vk: u16,
    pub scan: u16,
    pub flags: u32,
}

/// 当前键盘布局怎么打出一个字符：`VkKeyScanEx` 的结果。
#[derive(Clone, Copy)]
pub struct CharOnLayout {
    pub vk: u16,
    pub mods: Mods,
}

fn extended(vk: u16) -> bool {
    matches!(vk, 0x21..=0x28 | VK_DELETE)
}

/// 整个按键一次性交给 SendInput，中途失败也不会留下按住的修饰键。
pub fn events(
    key: Key,
    caps_lock: bool,
    on_layout: impl Fn(char) -> Option<CharOnLayout>,
    scan: impl Fn(u16) -> u16,
) -> Vec<KeyEvent> {
    let (vk, mods) = match key {
        Key::Vk { vk, mods } => (vk, mods),
        Key::Char(c) => match on_layout(c) {
            // 需要 AltGr 或布局里没有的字符，走 Unicode
            Some(found) if !found.mods.ctrl && !found.mods.alt => {
                let mut mods = found.mods;
                if caps_lock && c.is_alphabetic() {
                    mods.shift = !mods.shift;
                }
                (found.vk, mods)
            }
            _ => {
                let mut units = [0u16; 2];
                return c
                    .encode_utf16(&mut units)
                    .iter()
                    .flat_map(|&unit| {
                        [FLAG_UNICODE, FLAG_UNICODE | FLAG_UP].map(|flags| KeyEvent {
                            vk: 0,
                            scan: unit,
                            flags,
                        })
                    })
                    .collect();
            }
        },
    };
    let held: Vec<u16> = [
        (mods.ctrl, VK_CONTROL),
        (mods.alt, VK_MENU),
        (mods.shift, VK_SHIFT),
    ]
    .into_iter()
    .filter_map(|(on, vk)| on.then_some(vk))
    .collect();
    let event = |vk: u16, up: bool| KeyEvent {
        vk,
        scan: scan(vk),
        flags: if extended(vk) { FLAG_EXTENDED } else { 0 } | if up { FLAG_UP } else { 0 },
    };
    let mut out: Vec<KeyEvent> = held.iter().map(|&m| event(m, false)).collect();
    out.push(event(vk, false));
    out.push(event(vk, true));
    out.extend(held.iter().rev().map(|&m| event(m, true)));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHIFT: Mods = Mods {
        shift: true,
        ctrl: false,
        alt: false,
    };

    fn us(c: char) -> Option<CharOnLayout> {
        match c {
            'a'..='z' => Some(CharOnLayout {
                vk: c.to_ascii_uppercase() as u16,
                mods: Mods::default(),
            }),
            'A'..='Z' => Some(CharOnLayout {
                vk: c as u16,
                mods: SHIFT,
            }),
            '1' => Some(CharOnLayout {
                vk: 0x31,
                mods: Mods::default(),
            }),
            '!' => Some(CharOnLayout {
                vk: 0x31,
                mods: SHIFT,
            }),
            '€' => Some(CharOnLayout {
                vk: 0x45,
                mods: Mods::from_bits(6).unwrap(),
            }),
            _ => None,
        }
    }

    fn typed(c: char, caps: bool) -> Vec<(u16, bool)> {
        events(Key::char(c as u32).unwrap(), caps, us, |_| 0)
            .iter()
            .map(|e| (e.vk, e.flags & FLAG_UP == 0))
            .collect()
    }

    #[test]
    fn letters_and_symbols_press_the_keys_a_real_keyboard_would() {
        assert_eq!(typed('a', false), [(0x41, true), (0x41, false)]);
        let shifted = |vk| [(VK_SHIFT, true), (vk, true), (vk, false), (VK_SHIFT, false)];
        assert_eq!(typed('A', false), shifted(0x41));
        assert_eq!(typed('!', false), shifted(0x31));
    }

    #[test]
    fn caps_lock_flips_shift_for_letters_only() {
        assert_eq!(typed('A', true), [(0x41, true), (0x41, false)]);
        assert_eq!(typed('a', true).len(), 4);
        assert_eq!(typed('1', true), [(0x31, true), (0x31, false)]);
        assert_eq!(typed('!', true).len(), 4);
    }

    #[test]
    fn characters_the_layout_cannot_type_plainly_go_out_as_unicode() {
        for c in ['中', '€'] {
            let sent = events(Key::char(c as u32).unwrap(), false, us, |_| 0);
            assert_eq!(sent.len(), 2);
            assert!(sent
                .iter()
                .all(|e| e.vk == 0 && e.scan == c as u16 && e.flags & FLAG_UNICODE != 0));
        }
        assert_eq!(
            events(Key::char('😀' as u32).unwrap(), false, us, |_| 0).len(),
            4
        );
    }

    #[test]
    fn every_pressed_key_is_released() {
        let all = Mods::from_bits(7).unwrap();
        let sent = events(Key::vk(0x41, all).unwrap(), false, us, |_| 0);
        let downs: Vec<u16> = sent
            .iter()
            .filter(|e| e.flags & FLAG_UP == 0)
            .map(|e| e.vk)
            .collect();
        let mut ups: Vec<u16> = sent
            .iter()
            .filter(|e| e.flags & FLAG_UP != 0)
            .map(|e| e.vk)
            .collect();
        ups.sort();
        let mut sorted = downs.clone();
        sorted.sort();
        assert_eq!(sorted, ups);
    }

    #[test]
    fn arrows_are_extended_so_num_lock_cannot_turn_them_into_digits() {
        let sent = events(Key::vk(0x25, Mods::default()).unwrap(), false, us, |_| 0);
        assert!(sent.iter().all(|e| e.flags & FLAG_EXTENDED != 0));
    }

    #[test]
    fn refuses_windows_key_function_keys_and_secure_attention() {
        let none = Mods::default();
        for vk in [
            0u32, 0x5b, 0x5c, 0x5d, 0x5f, 0x10, 0x11, 0x12, 0x70, 0x73, 0x10041,
        ] {
            assert!(Key::vk(vk, none).is_none(), "vk {vk:#x}");
        }
        assert!(Key::vk(VK_DELETE as u32, Mods::from_bits(6).unwrap()).is_none());
        assert!(Key::vk(VK_DELETE as u32, none).is_some());
        assert!(Mods::from_bits(8).is_none());
    }

    #[test]
    fn control_characters_are_not_characters() {
        for code in [0u32, 8, 9, 10, 13, 27, 0x7f, 0x85, 0xd800, 0x110000] {
            assert!(Key::char(code).is_none(), "code {code:#x}");
        }
        assert!(Key::char(' ' as u32).is_some());
    }
}
