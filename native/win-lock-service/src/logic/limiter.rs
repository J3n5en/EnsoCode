//! 锁屏时最多让人猜几次密码。规则和数字与主进程的 LockInputLimiter 一致；
//! 这一份在服务里，绕过 EnsoCode 直接连管道的程序也受它约束。

use super::keys::{Key, VK_RETURN, VK_SPACE, VK_TAB};

pub const MAX_ATTEMPTS: u32 = 3;
pub const COOLDOWN_MS: u64 = 5 * 60_000;
/// 数字 PIN 输满位数会自动提交，不用按回车。所以没按回车也最多打这么多，再打就先记一次。
/// 数字按 4 个字符算：4 位 PIN 刚好用完一轮
const FREE_CHARS: u32 = 16;
const DIGIT_COST: u32 = 4;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Saved {
    pub attempts: u32,
    pub cooldown_until: u64,
    pub session: u32,
    /// 打过字、还没记账。普通用户能反复启停服务，不存下来的话每次启动都白得一轮免费的字数。
    /// 只存有没有，不存几个：这个值别的用户读得到
    pub typing: bool,
}

impl Saved {
    pub fn to_text(self) -> String {
        let typing = self.typing as u8;
        format!(
            "{} {} {} {typing}",
            self.attempts, self.cooldown_until, self.session
        )
    }

    pub fn from_text(text: &str) -> Option<Self> {
        let mut parts = text.split(' ');
        let saved = Self {
            attempts: parts.next()?.parse().ok()?,
            cooldown_until: parts.next()?.parse().ok()?,
            session: parts.next()?.parse().ok()?,
            // 旧版没有这一项
            typing: parts.next().is_some_and(|t| t != "0"),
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

#[derive(Clone, Copy)]
pub struct Limiter {
    saved: Saved,
    /// 上次提交或记账之后打了多少，数字更贵
    typed: u32,
    /// 这一轮已经因为字打得多记过一次，接下来那次回车不再记
    paid: bool,
    focus_moved: bool,
}

enum Kind {
    Submit,
    Printable(u32),
    Other,
}

impl Limiter {
    pub fn new(saved: Saved) -> Self {
        let midway = saved.attempts > 0 || saved.typing;
        Self {
            saved,
            // 重启后不知道之前打了几个字、焦点在哪，一律按最坏的算
            typed: if midway { FREE_CHARS } else { 0 },
            paid: false,
            focus_moved: midway,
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
            Kind::Printable(cost) => self.typed + cost > FREE_CHARS,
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
            Kind::Printable(cost) if charge => {
                self.typed = cost;
                self.paid = true;
            }
            Kind::Printable(cost) => self.typed += cost,
            Kind::Other => {}
        }
        if !charge {
            let first = matches!(kind, Kind::Printable(_)) && self.saved.attempts == 0;
            if !first || self.saved.typing {
                return Decision::Allow;
            }
            self.saved.typing = true;
            self.saved.session = session;
            return Decision::AllowAfterSaving(self.saved);
        }
        self.saved.typing = false;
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
            Key::Char(c) if c.is_numeric() => Kind::Printable(DIGIT_COST),
            Key::Vk {
                vk: 0x30..=0x39, ..
            } => Kind::Printable(DIGIT_COST),
            Key::Char(_) => Kind::Printable(1),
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
            Key::Vk { vk, .. } if vk == VK_SPACE || vk >= 0x30 => Kind::Printable(1),
            Key::Vk { .. } => Kind::Other,
        }
    }

    /// 只有被猜的那个会话真的解锁了才清零
    pub fn unlocked(&mut self, session: u32) -> Option<Saved> {
        let dirty = self.saved.attempts > 0 || self.saved.typing;
        if self.saved.session != session && dirty {
            return None;
        }
        self.typed = 0;
        self.paid = false;
        self.focus_moved = false;
        self.saved = Saved {
            session,
            ..Saved::default()
        };
        dirty.then_some(self.saved)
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
            .filter(|&&k| {
                let before = limiter.saved.attempts;
                limiter.before_key(k, 1, T0);
                limiter.saved.attempts > before
            })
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
        // 夹不夹回车、夹不夹字母都一样：4 位 PIN 最多猜 6 次就要等
        for filler in [None, Some(vk(VK_RETURN)), Some(Key::Char('a'))] {
            for every in 1..=12 {
                let mut l = Limiter::new(Saved::default());
                let mut digits = 0;
                for i in 0..1_000 {
                    if let Some(key) = filler.filter(|_| i % every == 0) {
                        l.before_key(key, 1, T0);
                    }
                    if l.before_key(vk(0x31), 1, T0) != Decision::Refuse {
                        digits += 1;
                    }
                }
                assert!(digits <= 24, "{digits} digits, filler every {every}");
            }
        }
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
    fn everyday_passwords_and_pins_cost_exactly_one_attempt() {
        for text in ["123456", "20261226", "hunter2026!", "Correct-Horse-1984"] {
            let mut l = Limiter::new(Saved::default());
            for attempt in 1..=3 {
                for c in text.chars() {
                    assert_ne!(l.before_key(Key::Char(c), 1, T0), Decision::Refuse);
                }
                l.before_key(vk(VK_RETURN), 1, T0);
                assert_eq!(l.saved.attempts, attempt, "{text}");
            }
        }
    }

    #[test]
    fn a_restart_does_not_hand_out_free_characters() {
        let used = Saved {
            attempts: 1,
            cooldown_until: 0,
            session: 1,
            typing: false,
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
        let old_format = Saved::from_text("3 99 7").unwrap();
        assert_eq!((old_format.attempts, old_format.typing), (3, false));
        for bad in ["", "1", "1 2", "1 2 3 1 5", "-1 2 3", "x y z"] {
            assert_eq!(Saved::from_text(bad), None, "{bad:?}");
        }
    }

    /// 攻击者能随时让服务退出再拉起来：按几个键就重启一次，也不能多猜
    #[test]
    fn restarting_after_every_few_keys_buys_nothing() {
        for every in 1..=20 {
            let mut disk = Saved::default();
            let mut l = Limiter::new(disk);
            let mut digits = 0;
            for i in 0..1_000 {
                if i % every == 0 {
                    l = Limiter::new(Saved::from_text(&disk.to_text()).unwrap());
                }
                match l.before_key(Key::Char('1'), 1, T0) {
                    Decision::Refuse => continue,
                    Decision::Allow => {}
                    Decision::AllowAfterSaving(saved) => disk = saved,
                }
                digits += 1;
            }
            assert!(digits <= 24, "{digits} digits, restart every {every}");
        }
    }

    #[test]
    fn unlocking_also_forgets_that_someone_was_typing() {
        let mut l = Limiter::new(Saved::default());
        l.before_key(Key::Char('a'), 1, T0);
        assert!(l.saved.typing);
        assert_eq!(
            l.unlocked(1),
            Some(Saved {
                session: 1,
                ..Saved::default()
            })
        );
        assert_eq!(l.unlocked(1), None);
    }

    fn press(l: &mut Limiter, disk: &mut Saved, key: Key) -> bool {
        match l.before_key(key, 1, T0) {
            Decision::Refuse => false,
            Decision::Allow => true,
            Decision::AllowAfterSaving(saved) => {
                *disk = saved;
                true
            }
        }
    }

    /// 打完字按 Tab 到「提交」按钮，重启服务，再按空格：空格仍是提交
    #[test]
    fn a_restart_does_not_forget_where_the_focus_went() {
        let mut disk = Saved::default();
        let mut submissions = 0;
        for _ in 0..20 {
            let mut l = Limiter::new(disk);
            press(&mut l, &mut disk, Key::Char('a'));
            press(&mut l, &mut disk, vk(VK_TAB));
            let mut l = Limiter::new(disk);
            for key in [vk(VK_SPACE), Key::Char('b'), vk(VK_RETURN)] {
                let sent = press(&mut l, &mut disk, key);
                submissions += (sent && key != Key::Char('b')) as u32;
            }
        }
        assert!(submissions <= MAX_ATTEMPTS, "{submissions} submissions");
    }
}
