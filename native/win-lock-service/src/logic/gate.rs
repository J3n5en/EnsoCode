//! worker 每次截图、每次送键之前都问这里一次。答案只有「现在可以」才动手。

/// 从密码页回到 Default 桌面有两种可能：退回了封面，或者刚解锁。
/// 系统的「已锁屏」标志可能晚一点才变，所以先停这么久，等它给出准话。
pub const SETTLE_MS: u64 = 1_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Desk {
    /// 锁屏封面；解锁后也是用户自己的桌面
    Default,
    /// 密码页
    Winlogon,
}

impl Desk {
    pub fn from_name(name: &str) -> Option<Self> {
        if name.eq_ignore_ascii_case("Default") {
            Some(Self::Default)
        } else if name.eq_ignore_ascii_case("Winlogon") {
            Some(Self::Winlogon)
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Seen {
    /// 自己的会话是控制台会话、有用户登录、并且仍锁着；查不出来算没锁
    pub locked: bool,
    /// 现在收键盘的桌面
    pub input: Option<Desk>,
    /// 当前线程绑着的桌面
    pub bound: Option<Desk>,
    /// 最前面的窗口是系统的锁屏封面。只看得到自己绑着的那个桌面，所以换绑之后才作数
    pub cover: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Act,
    /// 收键盘的桌面换了，要换一个线程重新绑定
    Rebind,
    /// 还说不准，这会儿的键丢掉、画面不发
    Hold,
    /// 已解锁，或会话换了人：worker 退出，不再恢复
    Ended,
}

#[derive(Default)]
pub struct Gate {
    last: Option<Desk>,
    hold_until: u64,
    ended: bool,
}

impl Gate {
    pub fn check(&mut self, now_ms: u64, seen: Seen) -> Verdict {
        if self.ended || !seen.locked {
            self.ended = true;
            return Verdict::Ended;
        }
        let Some(input) = seen.input else {
            return Verdict::Hold;
        };
        // worker 也可能恰好在解锁途中启动，所以第一次就看到 Default 同样要等
        if input == Desk::Default && self.last != Some(Desk::Default) {
            self.hold_until = now_ms + SETTLE_MS;
        }
        self.last = Some(input);
        if input == Desk::Default && now_ms < self.hold_until {
            Verdict::Hold
        } else if seen.bound != Some(input) {
            Verdict::Rebind
        } else if input == Desk::Default && !seen.cover {
            // 封面和用户的桌面同名：前面不是封面，就可能已经是用户的窗口了
            Verdict::Hold
        } else {
            Verdict::Act
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Desk::*;

    fn on(desk: Desk) -> Seen {
        Seen {
            locked: true,
            input: Some(desk),
            bound: Some(desk),
            cover: desk == Default,
        }
    }

    #[test]
    fn without_the_cover_in_front_the_default_desktop_is_off_limits() {
        let mut g = Gate::default();
        g.check(0, on(Default));
        assert_eq!(g.check(5_000, on(Default)), Verdict::Act);
        // 指纹解锁没经过密码页，锁屏标志也还没变；或者有程序把管理员窗口弄到了前面
        let bare = Seen {
            cover: false,
            ..on(Default)
        };
        for t in [5_001, 6_500, 60_000] {
            assert_eq!(g.check(t, bare), Verdict::Hold);
        }
        assert_eq!(g.check(60_001, on(Default)), Verdict::Act);
    }

    #[test]
    fn follows_the_input_desktop_from_cover_to_password_page() {
        let mut g = Gate::default();
        g.check(0, on(Default));
        assert_eq!(g.check(SETTLE_MS, on(Default)), Verdict::Act);
        let moved = Seen {
            bound: Some(Default),
            ..on(Winlogon)
        };
        assert_eq!(g.check(1_100, moved), Verdict::Rebind);
        assert_eq!(g.check(1_101, on(Winlogon)), Verdict::Act);
    }

    #[test]
    fn right_after_unlock_nothing_reaches_the_users_desktop() {
        let mut g = Gate::default();
        assert_eq!(g.check(0, on(Winlogon)), Verdict::Act);
        // 桌面已经切回 Default，锁屏标志还没变
        for t in [10, 500, 999] {
            assert_eq!(g.check(t, on(Default)), Verdict::Hold);
        }
        let unlocked = Seen {
            locked: false,
            ..on(Default)
        };
        assert_eq!(g.check(1_000, unlocked), Verdict::Ended);
    }

    #[test]
    fn password_page_falling_back_to_the_cover_works_again_after_the_wait() {
        let mut g = Gate::default();
        g.check(0, on(Winlogon));
        assert_eq!(g.check(5_000, on(Default)), Verdict::Hold);
        assert_eq!(g.check(5_000 + SETTLE_MS, on(Default)), Verdict::Act);
        assert_eq!(g.check(7_000, on(Winlogon)), Verdict::Act);
        assert_eq!(g.check(7_001, on(Default)), Verdict::Hold);
    }

    #[test]
    fn a_worker_started_during_the_unlock_does_not_act_either() {
        assert_eq!(Gate::default().check(0, on(Default)), Verdict::Hold);
    }

    #[test]
    fn unlock_is_final() {
        let mut g = Gate::default();
        let unlocked = Seen {
            locked: false,
            ..on(Winlogon)
        };
        assert_eq!(g.check(0, unlocked), Verdict::Ended);
        assert_eq!(g.check(60_000, on(Winlogon)), Verdict::Ended);
    }

    #[test]
    fn unknown_or_unreadable_desktops_are_left_alone() {
        assert_eq!(Desk::from_name("Screen-saver"), None);
        assert_eq!(Desk::from_name(""), None);
        assert_eq!(Desk::from_name("winlogon"), Some(Winlogon));
        let mut g = Gate::default();
        let unreadable = Seen {
            input: None,
            ..on(Winlogon)
        };
        assert_eq!(g.check(0, unreadable), Verdict::Hold);
        assert_eq!(g.check(1, on(Winlogon)), Verdict::Act);
    }
}
