//! 锁屏时最多让人猜几次密码。规则和数字与主进程的 LockInputLimiter 一致；
//! 这一份在服务里，绕过 EnsoCode 直接连管道的程序也受它约束。

use super::keys::{Key, VK_RETURN, VK_SPACE, VK_TAB};

pub const MAX_ATTEMPTS: u32 = 3;
pub const COOLDOWN_MS: u64 = 5 * 60_000;
/// 数字 PIN 输满位数会自动提交，不用按回车。所以没按回车也最多打这么多字，再打就先记一次
const FREE_CHARS: u32 = 16;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Saved {
    pub attempts: u32,
    pub cooldown_until: u64,
    pub session: u32,
}

impl Saved {
    pub fn to_text(self) -> String {
        format!("{} {} {}", self.attempts, self.cooldown_until, self.session)
    }

    pub fn from_text(text: &str) -> Option<Self> {
        let mut parts = text.split(' ');
        let saved = Self {
            attempts: parts.next()?.parse().ok()?,
            cooldown_until: parts.next()?.parse().ok()?,
            session: parts.next()?.parse().ok()?,
        };
        parts.next().is_none().then_some(saved)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Allowance {
    pub remaining: u8,
    pub retry_after_ms: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Refuse,
    Allow,
    /// 新账本存好了才能送
    AllowAfterSaving(Saved),
}

pub struct Limiter {
    saved: Saved,
    /// 上次提交或记账之后打了几个字
    typed: u32,
    /// 这一轮已经因为字打得多记过一次，接下来那次回车不再记
    paid: bool,
    focus_moved: bool,
}

enum Kind {
    Submit,
    Printable,
    Other,
}

impl Limiter {
    pub fn new(saved: Saved) -> Self {
        Self {
            saved,
            // 重启不能白得一轮免费的字数
            typed: if saved.attempts > 0 { FREE_CHARS } else { 0 },
            paid: false,
            focus_moved: false,
        }
    }

    fn cooling(&self, now_ms: u64) -> u64 {
        // 系统时钟往回调时，也不会等得比一次冷却更久
        self.saved
            .cooldown_until
            .saturating_sub(now_ms)
            .min(COOLDOWN_MS)
    }

    pub fn allowance(&self, now_ms: u64) -> Allowance {
        Allowance {
            remaining: MAX_ATTEMPTS.saturating_sub(self.saved.attempts) as u8,
            // 已经记过账的这一轮要让人打完
            retry_after_ms: if self.paid {
                0
            } else {
                self.cooling(now_ms) as u32
            },
        }
    }

    pub fn before_key(&mut self, key: Key, session: u32, now_ms: u64) -> Decision {
        let kind = self.kind(key);
        let charge = match kind {
            Kind::Submit => !self.paid,
            Kind::Printable => self.typed >= FREE_CHARS,
            Kind::Other => false,
        };
        if self.cooling(now_ms) > 0 && (charge || !self.paid) {
            return Decision::Refuse;
        }
        match kind {
            Kind::Submit => {
                self.typed = 0;
                self.paid = false;
                self.focus_moved = false;
            }
            Kind::Printable if charge => {
                self.typed = 1;
                self.paid = true;
            }
            Kind::Printable => self.typed += 1,
            Kind::Other => {}
        }
        if !charge {
            return Decision::Allow;
        }
        self.saved.attempts = self.saved.attempts.saturating_add(1);
        self.saved.session = session;
        if self.saved.attempts >= MAX_ATTEMPTS {
            self.saved.cooldown_until = now_ms.saturating_add(COOLDOWN_MS);
        }
        Decision::AllowAfterSaving(self.saved)
    }

    fn kind(&mut self, key: Key) -> Kind {
        match key {
            // 焦点移到「提交」按钮上时，空格就是提交
            Key::Char(' ') | Key::Vk { vk: VK_SPACE, .. } if self.focus_moved => Kind::Submit,
            Key::Char(_) => Kind::Printable,
            Key::Vk { vk: VK_RETURN, .. } => Kind::Submit,
            // Ctrl+M、Ctrl+J 等同回车
            Key::Vk {
                vk: 0x4d | 0x4a,
                mods,
            } if mods.ctrl => Kind::Submit,
            Key::Vk {
                vk: VK_TAB | 0x25..=0x28,
                ..
            } => {
                self.focus_moved = true;
                Kind::Other
            }
            Key::Vk { vk, .. } if vk == VK_SPACE || vk >= 0x30 => Kind::Printable,
            Key::Vk { .. } => Kind::Other,
        }
    }

    /// 只有被猜的那个会话真的解锁了才清零
    pub fn unlocked(&mut self, session: u32) -> Option<Saved> {
        if self.saved.session != session && self.saved.attempts > 0 {
            return None;
        }
        self.typed = 0;
        self.paid = false;
        self.focus_moved = false;
        let had_count = self.saved.attempts > 0;
        self.saved = Saved {
            session,
            ..Saved::default()
        };
        had_count.then_some(self.saved)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logic::keys::Mods;

    const T0: u64 = 1_800_000_000_000;

    fn vk(vk: u16) -> Key {
        Key::vk(vk as u32, Mods::default()).unwrap()
    }
    fn ctrl(c: char) -> Key {
        Key::vk(c as u32, Mods::from_bits(2).unwrap()).unwrap()
    }
    fn count(limiter: &mut Limiter, keys: &[Key]) -> usize {
        keys.iter()
            .filter(|&&k| matches!(limiter.before_key(k, 1, T0), Decision::AllowAfterSaving(_)))
            .count()
    }

    #[test]
    fn third_submission_starts_a_five_minute_wait() {
        let mut l = Limiter::new(Saved::default());
        assert_eq!(count(&mut l, &[vk(VK_RETURN); 2]), 2);
        assert_eq!(
            l.allowance(T0),
            Allowance {
                remaining: 1,
                retry_after_ms: 0
            }
        );
        l.before_key(vk(VK_RETURN), 1, T0);
        assert_eq!(
            l.allowance(T0),
            Allowance {
                remaining: 0,
                retry_after_ms: 300_000
            }
        );
        assert_eq!(l.allowance(T0 + COOLDOWN_MS).retry_after_ms, 0);
        // 冷却过后每次提交都再等一轮
        l.before_key(vk(VK_RETURN), 1, T0 + COOLDOWN_MS);
        assert_eq!(l.allowance(T0 + COOLDOWN_MS).retry_after_ms, 300_000);
    }

    #[test]
    fn every_way_to_submit_is_counted() {
        for keys in [
            vec![vk(VK_RETURN)],
            vec![ctrl('M')],
            vec![ctrl('J')],
            vec![vk(VK_TAB), vk(VK_SPACE)],
            vec![vk(VK_TAB), vk(VK_TAB), Key::Char(' ')],
            vec![vk(0x27), vk(VK_SPACE)],
        ] {
            assert_eq!(count(&mut Limiter::new(Saved::default()), &keys), 1);
        }
    }

    #[test]
    fn ordinary_typing_is_free() {
        let mut l = Limiter::new(Saved::default());
        let keys: Vec<Key> = "hunter2 M!"
            .chars()
            .map(Key::Char)
            .chain([vk(8), vk(0x1b), ctrl('A')])
            .collect();
        assert_eq!(count(&mut l, &keys), 0);
        assert_eq!(count(&mut l, &[vk(VK_SPACE)]), 0);
    }

    #[test]
    fn pins_that_submit_themselves_still_run_out() {
        let mut l = Limiter::new(Saved::default());
        let sent = (0..1_000)
            .filter(|_| l.before_key(Key::Char('1'), 1, T0) != Decision::Refuse)
            .count();
        assert_eq!(sent, 4 * FREE_CHARS as usize);
        assert_eq!(l.before_key(vk(0x31), 1, T0), Decision::Refuse);
    }

    #[test]
    fn a_long_password_costs_one_attempt_and_can_always_be_finished() {
        let mut l = Limiter::new(Saved::default());
        let mut now = T0;
        for attempt in 1..=5u32 {
            for _ in 0..30 {
                assert_ne!(l.before_key(Key::Char('x'), 1, now), Decision::Refuse);
            }
            assert_eq!(l.before_key(vk(VK_RETURN), 1, now), Decision::Allow);
            assert_eq!(l.saved.attempts, attempt);
            if attempt >= MAX_ATTEMPTS {
                assert_eq!(l.before_key(Key::Char('x'), 1, now), Decision::Refuse);
                now += COOLDOWN_MS;
            }
        }
    }

    #[test]
    fn a_restart_does_not_hand_out_free_characters() {
        let used = Saved {
            attempts: 1,
            cooldown_until: 0,
            session: 1,
        };
        let mut l = Limiter::new(used);
        assert!(matches!(
            l.before_key(Key::Char('1'), 1, T0),
            Decision::AllowAfterSaving(_)
        ));
    }

    #[test]
    fn only_the_guessed_session_unlocking_clears_the_count() {
        let mut l = Limiter::new(Saved::default());
        l.before_key(vk(VK_RETURN), 1, T0);
        assert_eq!(l.unlocked(2), None);
        assert_eq!(l.allowance(T0).remaining, 2);
        assert!(l.unlocked(1).is_some());
        assert_eq!(l.allowance(T0).remaining, 3);
        assert_eq!(l.unlocked(1), None, "nothing left to save");
    }

    #[test]
    fn survives_a_restart_and_a_clock_set_back() {
        let mut l = Limiter::new(Saved::default());
        let mut saved = Saved::default();
        for _ in 0..3 {
            let Decision::AllowAfterSaving(next) = l.before_key(vk(VK_RETURN), 7, T0) else {
                panic!("not counted");
            };
            saved = next;
        }
        let l = Limiter::new(Saved::from_text(&saved.to_text()).unwrap());
        assert_eq!(l.allowance(T0 + 1_000).retry_after_ms, 299_000);
        assert_eq!(l.allowance(0).retry_after_ms, 300_000);
        for bad in ["", "1", "1 2", "1 2 3 4", "-1 2 3", "x y z"] {
            assert_eq!(Saved::from_text(bad), None, "{bad:?}");
        }
    }
}
