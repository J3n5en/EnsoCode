//! 服务的全部决定。输入是发生了什么和系统现在的样子，输出是要做的事；自己不碰系统。

use super::limiter::{Decision, Limiter, Saved};
use super::protocol::{
    Command, Event, HelloStatus, KeyOutcome, StreamOptions, Unavailable, PROTOCOL,
};

/// EnsoCode 收到锁屏通知可能比系统标志变得早，先等一会儿
const ARM_MS: u64 = 5_000;
/// worker 最多这么久要给按键一个答复，不答就杀掉它，免得按键晚到
pub const KEY_REPLY_MS: u64 = 2_000;
const MAX_WORKER_FAILURES: u32 = 3;
/// 没有通过校验的 EnsoCode 连着这么久，服务就自己退出。够 EnsoCode 断开后马上重连
pub const ALONE_MS: u64 = 10_000;
/// 解锁桌面的高权限输入 worker 空闲超过 30 秒自动退出，不常驻用户会话
pub const DESKTOP_IDLE_MS: u64 = 30_000;
pub const DESKTOP_REPLY_MS: u64 = 2_000;
const MAX_PENDING_DESKTOP: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Console {
    /// 没人登录，或在登录界面
    Empty,
    Unlocked(u32),
    Locked(u32),
}

#[derive(Clone, Copy, Debug)]
pub struct Now {
    pub ms: u64,
    /// 只增不减，改系统时间不影响它
    pub up_ms: u64,
    pub console: Console,
}

pub enum Input {
    /// 通过校验时是对方的会话号
    Connected {
        caller: Result<u32, HelloStatus>,
    },
    Disconnected,
    Client(Command),
    /// 序号用来分辨已经换掉的 worker
    Worker(u32, Event),
    WorkerGone(u32),
    DesktopWorker(u32, Event),
    DesktopWorkerGone(u32),
    SecureDesktopWorker(u32, Event),
    SecureDesktopWorkerGone(u32),
    /// 会话变化，或到点检查
    Tick,
}

pub enum Effect {
    Send(Event),
    Hangup,
    StartWorker {
        serial: u32,
        session: u32,
        options: StreamOptions,
    },
    StopWorker,
    ToWorker(Command),
    StartDesktopWorker {
        serial: u32,
        session: u32,
    },
    StopDesktopWorker,
    ToDesktopWorker(Command),
    StartSecureDesktopWorker {
        serial: u32,
        session: u32,
        options: StreamOptions,
    },
    StopSecureDesktopWorker,
    ToSecureDesktopWorker(Command),
    /// EnsoCode 不在了，服务退出
    Exit,
}

enum Peer {
    None,
    /// 还没说 Hello
    New(Result<u32, HelloStatus>),
    Ready(u32),
}

struct Stream {
    options: StreamOptions,
    asked_at: u64,
    worker: Option<u32>,
    failures: u32,
    /// 第一帧到了才收按键：用户看得见才打得了字
    shown: bool,
    pending: Option<(u32, u64)>,
}

struct DesktopWorkerState {
    serial: u32,
    last_used_up_ms: u64,
    pending: Vec<(u32, u64)>,
}

struct SecureDesktopState {
    serial: u32,
    pending: Vec<(u32, u64)>,
}

pub struct Core {
    peer: Peer,
    stream: Option<Stream>,
    desktop: Option<DesktopWorkerState>,
    secure_desktop: Option<SecureDesktopState>,
    limiter: Limiter,
    serial: u32,
    alone_since: Option<u64>,
}

impl Core {
    pub fn new(saved: Saved) -> Self {
        Self {
            peer: Peer::None,
            stream: None,
            desktop: None,
            secure_desktop: None,
            limiter: Limiter::new(saved),
            serial: 0,
            alone_since: Some(0),
        }
    }

    /// 没有 EnsoCode 连着，正在等退出
    pub fn alone(&self) -> bool {
        self.alone_since.is_some()
    }

    pub fn streaming(&self) -> bool {
        self.stream.is_some()
    }

    pub fn desktop_active(&self) -> bool {
        self.desktop.is_some()
    }

    pub fn secure_desktop_active(&self) -> bool {
        self.secure_desktop.is_some()
    }

    /// `save` 把次数账本落盘，返回是否存好了；没存好的那个键不送
    pub fn step(
        &mut self,
        input: Input,
        now: Now,
        save: &mut dyn FnMut(Saved) -> bool,
    ) -> Vec<Effect> {
        let mut out = Vec::new();
        if let Console::Unlocked(session) = now.console {
            if let Some(cleared) = self.limiter.unlocked(session) {
                save(cleared);
            }
        }
        match input {
            Input::Connected { caller } => {
                self.stop(&mut out);
                self.stop_desktop(&mut out);
                self.stop_secure_desktop(false, &mut out);
                self.peer = Peer::New(caller);
            }
            Input::Disconnected => {
                self.stop(&mut out);
                self.stop_desktop(&mut out);
                self.stop_secure_desktop(false, &mut out);
                self.peer = Peer::None;
            }
            Input::Client(command) => self.client(command, now, save, &mut out),
            Input::Worker(serial, event) => self.worker(serial, event, now, &mut out),
            Input::WorkerGone(serial) => self.worker_gone(serial, now, &mut out),
            Input::DesktopWorker(serial, event) => self.desktop_worker(serial, event, &mut out),
            Input::DesktopWorkerGone(serial) => self.desktop_worker_gone(serial, &mut out),
            Input::SecureDesktopWorker(serial, event) => {
                self.secure_desktop_worker(serial, event, now, &mut out)
            }
            Input::SecureDesktopWorkerGone(serial) => {
                self.secure_desktop_worker_gone(serial, &mut out)
            }
            Input::Tick => {}
        }
        self.settle(now, &mut out);
        if matches!(self.peer, Peer::Ready(_)) {
            self.alone_since = None;
        } else if now.up_ms - *self.alone_since.get_or_insert(now.up_ms) >= ALONE_MS {
            out.push(Effect::Exit);
        }
        out
    }

    fn client(
        &mut self,
        command: Command,
        now: Now,
        save: &mut dyn FnMut(Saved) -> bool,
        out: &mut Vec<Effect>,
    ) {
        match (&self.peer, command) {
            (Peer::New(caller), Command::Hello { protocol }) => {
                let caller = *caller;
                out.push(Effect::Send(Event::Hello {
                    protocol: PROTOCOL,
                    status: caller.err().unwrap_or(HelloStatus::Ready),
                }));
                match caller {
                    Ok(id) if protocol == PROTOCOL => self.peer = Peer::Ready(id),
                    _ => out.push(Effect::Hangup),
                }
            }
            (Peer::Ready(_), Command::Start(options)) => {
                self.stop(out);
                self.stream = Some(Stream {
                    options,
                    asked_at: now.ms,
                    worker: None,
                    failures: 0,
                    shown: false,
                    pending: None,
                });
            }
            (Peer::Ready(_), Command::Stop) => self.stop(out),
            (Peer::Ready(session), Command::Key { id, key }) => {
                let session = *session;
                let ready = now.console == Console::Locked(session)
                    && self
                        .stream
                        .as_ref()
                        .is_some_and(|s| s.shown && s.worker.is_some() && s.pending.is_none());
                if !ready {
                    self.reply(id, KeyOutcome::Dropped, now, out);
                    return;
                }
                // 先记后发：发到一半崩溃也不会少算
                let unchanged = self.limiter;
                match self.limiter.before_key(key, session, now.ms) {
                    Decision::Refuse => return self.reply(id, KeyOutcome::Limited, now, out),
                    Decision::AllowAfterSaving(saved) if !save(saved) => {
                        // 没存好就当没按过，下一个键还得先存
                        self.limiter = unchanged;
                        return self.reply(id, KeyOutcome::Dropped, now, out);
                    }
                    Decision::Allow | Decision::AllowAfterSaving(_) => {}
                }
                if let Some(stream) = &mut self.stream {
                    stream.pending = Some((id, now.ms + KEY_REPLY_MS));
                }
                out.push(Effect::ToWorker(command));
            }
            (Peer::Ready(session), Command::StartSecureDesktop(options)) => {
                let session = *session;
                self.stop_secure_desktop(false, out);
                if now.console != Console::Unlocked(session) {
                    out.push(Effect::Send(Event::SecureDesktopInactive));
                    return;
                }
                self.serial = self.serial.wrapping_add(1);
                self.secure_desktop = Some(SecureDesktopState {
                    serial: self.serial,
                    pending: Vec::new(),
                });
                out.push(Effect::StartSecureDesktopWorker {
                    serial: self.serial,
                    session,
                    options,
                });
            }
            (Peer::Ready(_), Command::StopSecureDesktop) => {
                self.stop_secure_desktop(false, out);
            }
            (
                Peer::Ready(session),
                cmd @ (Command::DesktopMouse { id, .. } | Command::DesktopKey { id, .. }),
            ) => {
                let session = *session;
                if now.console != Console::Unlocked(session) {
                    out.push(Effect::Send(Event::DesktopInputDone { id, sent: false }));
                    return;
                }
                // UAC 安全桌面活跃时，把鼠键直接送给绑定在 Winlogon 桌面的 worker
                if let Some(secure) = &mut self.secure_desktop {
                    if secure.pending.len() >= MAX_PENDING_DESKTOP {
                        out.push(Effect::Send(Event::DesktopInputDone { id, sent: false }));
                        return;
                    }
                    secure.pending.push((id, now.ms + DESKTOP_REPLY_MS));
                    out.push(Effect::ToSecureDesktopWorker(cmd));
                    return;
                }
                if self.desktop.is_none() {
                    self.serial = self.serial.wrapping_add(1);
                    self.desktop = Some(DesktopWorkerState {
                        serial: self.serial,
                        last_used_up_ms: now.up_ms,
                        pending: Vec::new(),
                    });
                    out.push(Effect::StartDesktopWorker {
                        serial: self.serial,
                        session,
                    });
                }
                if let Some(desk) = &mut self.desktop {
                    if desk.pending.len() >= MAX_PENDING_DESKTOP {
                        out.push(Effect::Send(Event::DesktopInputDone { id, sent: false }));
                        return;
                    }
                    desk.last_used_up_ms = now.up_ms;
                    desk.pending.push((id, now.ms + DESKTOP_REPLY_MS));
                }
                out.push(Effect::ToDesktopWorker(cmd));
            }
            // 次序不对，不是 EnsoCode
            _ => out.push(Effect::Hangup),
        }
    }

    fn worker(&mut self, serial: u32, event: Event, now: Now, out: &mut Vec<Effect>) {
        let Some(stream) = self.stream.as_mut().filter(|s| s.worker == Some(serial)) else {
            return;
        };
        match event {
            // 必须是连接者自己的会话：同一刻可能刚切到另一个也锁着的用户
            Event::Frame { .. } if matches!(self.peer, Peer::Ready(id) if now.console == Console::Locked(id)) =>
            {
                stream.shown = true;
                stream.failures = 0;
                out.push(Effect::Send(event));
            }
            Event::KeyDone { id, sent } => {
                if stream.pending.take_if(|(p, _)| *p == id).is_some() {
                    let outcome = if sent {
                        KeyOutcome::Sent
                    } else {
                        KeyOutcome::Dropped
                    };
                    self.reply(id, outcome, now, out);
                }
            }
            _ => {}
        }
    }

    fn worker_gone(&mut self, serial: u32, now: Now, out: &mut Vec<Effect>) {
        let Some(stream) = self.stream.as_mut().filter(|s| s.worker == Some(serial)) else {
            return;
        };
        stream.worker = None;
        stream.failures += 1;
        let failed = stream.failures >= MAX_WORKER_FAILURES;
        if let Some((id, _)) = stream.pending.take() {
            self.reply(id, KeyOutcome::Dropped, now, out);
        }
        // 还能重试时由 settle 重新启动
        out.push(Effect::StopWorker);
        if failed {
            self.stream = None;
            out.push(Effect::Send(Event::Unavailable(Unavailable::Capture)));
        }
    }

    fn desktop_worker(&mut self, serial: u32, event: Event, out: &mut Vec<Effect>) {
        let Some(desk) = self.desktop.as_mut().filter(|d| d.serial == serial) else {
            return;
        };
        let Event::DesktopInputDone { id, sent } = event else {
            return;
        };
        if let Some(pos) = desk.pending.iter().position(|(p, _)| *p == id) {
            desk.pending.remove(pos);
            out.push(Effect::Send(Event::DesktopInputDone { id, sent }));
        }
    }

    fn desktop_worker_gone(&mut self, serial: u32, out: &mut Vec<Effect>) {
        if self.desktop.as_ref().is_some_and(|d| d.serial == serial) {
            self.stop_desktop(out);
        }
    }

    fn stop_desktop(&mut self, out: &mut Vec<Effect>) {
        if let Some(desk) = self.desktop.take() {
            for (id, _) in desk.pending {
                out.push(Effect::Send(Event::DesktopInputDone { id, sent: false }));
            }
            out.push(Effect::StopDesktopWorker);
        }
    }

    fn secure_desktop_worker(
        &mut self,
        serial: u32,
        event: Event,
        now: Now,
        out: &mut Vec<Effect>,
    ) {
        let Some(secure) = self.secure_desktop.as_mut().filter(|s| s.serial == serial) else {
            return;
        };
        match event {
            Event::Frame { .. } if matches!(self.peer, Peer::Ready(id) if now.console == Console::Unlocked(id)) =>
            {
                out.push(Effect::Send(event));
            }
            Event::DesktopInputDone { id, sent } => {
                if let Some(pos) = secure.pending.iter().position(|(p, _)| *p == id) {
                    secure.pending.remove(pos);
                    out.push(Effect::Send(Event::DesktopInputDone { id, sent }));
                }
            }
            Event::SecureDesktopInactive => {
                self.stop_secure_desktop(true, out);
            }
            _ => {}
        }
    }

    fn secure_desktop_worker_gone(&mut self, serial: u32, out: &mut Vec<Effect>) {
        if self
            .secure_desktop
            .as_ref()
            .is_some_and(|s| s.serial == serial)
        {
            self.stop_secure_desktop(true, out);
        }
    }

    fn stop_secure_desktop(&mut self, notify: bool, out: &mut Vec<Effect>) {
        if let Some(secure) = self.secure_desktop.take() {
            for (id, _) in secure.pending {
                out.push(Effect::Send(Event::DesktopInputDone { id, sent: false }));
            }
            out.push(Effect::StopSecureDesktopWorker);
            if notify {
                out.push(Effect::Send(Event::SecureDesktopInactive));
            }
        }
    }

    /// 每一步之后都让 worker 的有无与锁屏状态对上
    fn settle(&mut self, now: Now, out: &mut Vec<Effect>) {
        let Peer::Ready(session) = self.peer else {
            return;
        };
        if let Some(desk) = &mut self.desktop {
            let mut expired = Vec::new();
            desk.pending.retain(|&(id, until)| {
                if now.ms >= until {
                    expired.push(id);
                    false
                } else {
                    true
                }
            });
            for id in expired {
                out.push(Effect::Send(Event::DesktopInputDone { id, sent: false }));
            }
            if now.console != Console::Unlocked(session)
                || now.up_ms.saturating_sub(desk.last_used_up_ms) >= DESKTOP_IDLE_MS
            {
                self.stop_desktop(out);
            }
        }
        if let Some(secure) = &mut self.secure_desktop {
            let mut expired = Vec::new();
            secure.pending.retain(|&(id, until)| {
                if now.ms >= until {
                    expired.push(id);
                    false
                } else {
                    true
                }
            });
            for id in expired {
                out.push(Effect::Send(Event::DesktopInputDone { id, sent: false }));
            }
            if now.console != Console::Unlocked(session) {
                self.stop_secure_desktop(true, out);
            }
        }
        let Some(stream) = &mut self.stream else {
            return;
        };
        if now.console != Console::Locked(session) {
            let waited = now.ms.saturating_sub(stream.asked_at) >= ARM_MS;
            if stream.worker.is_some() || stream.shown || waited {
                self.finish_pending(now, out);
                self.stop(out);
                out.push(Effect::Send(Event::Unavailable(Unavailable::NotLocked)));
            }
            return;
        }
        if stream.pending.is_some_and(|(_, until)| now.ms >= until) {
            if let Some(serial) = stream.worker {
                self.worker_gone(serial, now, out);
            }
        }
        if let Some(stream) = self.stream.as_mut().filter(|s| s.worker.is_none()) {
            self.serial = self.serial.wrapping_add(1);
            stream.worker = Some(self.serial);
            out.push(Effect::StartWorker {
                serial: self.serial,
                session,
                options: stream.options,
            });
        }
    }

    fn finish_pending(&mut self, now: Now, out: &mut Vec<Effect>) {
        if let Some((id, _)) = self.stream.as_mut().and_then(|s| s.pending.take()) {
            self.reply(id, KeyOutcome::Dropped, now, out);
        }
    }

    fn stop(&mut self, out: &mut Vec<Effect>) {
        if self.stream.take().is_some_and(|s| s.worker.is_some()) {
            out.push(Effect::StopWorker);
        }
    }

    fn reply(&self, id: u32, outcome: KeyOutcome, now: Now, out: &mut Vec<Effect>) {
        let allowance = self.limiter.allowance(now.ms);
        out.push(Effect::Send(Event::KeyResult {
            id,
            outcome,
            remaining: allowance.remaining,
            retry_after_ms: allowance.retry_after_ms,
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logic::keys::{Key, Mods};

    const OPTIONS: StreamOptions = StreamOptions {
        max_width: 1920,
        max_height: 1200,
        quality: 80,
    };

    /// 把副作用写成短句，断言读起来就是「发生了什么」
    struct Rig {
        core: Core,
        ms: u64,
        console: Console,
        disk_ok: bool,
    }

    impl Rig {
        fn new(console: Console) -> Self {
            Self {
                core: Core::new(Saved::default()),
                ms: 1_000_000,
                console,
                disk_ok: true,
            }
        }
        fn step(&mut self, input: Input) -> Vec<String> {
            let now = Now {
                ms: self.ms,
                up_ms: self.ms - 1_000_000,
                console: self.console,
            };
            let mut log = Vec::new();
            let ok = self.disk_ok;
            let effects = self.core.step(input, now, &mut |s| {
                log.push(format!("save {}", s.attempts));
                ok
            });
            log.extend(effects.into_iter().map(|e| match e {
                Effect::Send(Event::Hello { status, .. }) => format!("hello {status:?}"),
                Effect::Send(Event::Frame { .. }) => "frame".into(),
                Effect::Send(Event::KeyResult { id, outcome, .. }) => {
                    format!("key {id} {outcome:?}")
                }
                Effect::Send(Event::Unavailable(r)) => format!("unavailable {r:?}"),
                Effect::Send(Event::KeyDone { .. }) => "leaked worker event".into(),
                Effect::Send(Event::DesktopInputDone { id, sent }) => {
                    format!("desktop {id} {sent}")
                }
                Effect::Send(Event::SecureDesktopInactive) => "secure-inactive".into(),
                Effect::Hangup => "hangup".into(),
                Effect::StartWorker {
                    serial, session, ..
                } => format!("start {serial} in {session}"),
                Effect::StopWorker => "stop".into(),
                Effect::ToWorker(Command::Key { id, .. }) => format!("press {id}"),
                Effect::ToWorker(_) => "to worker".into(),
                Effect::StartDesktopWorker { serial, session } => {
                    format!("start-desktop {serial} in {session}")
                }
                Effect::StopDesktopWorker => "stop-desktop".into(),
                Effect::ToDesktopWorker(Command::DesktopMouse { id, .. }) => {
                    format!("desktop-mouse {id}")
                }
                Effect::ToDesktopWorker(Command::DesktopKey { id, .. }) => {
                    format!("desktop-key {id}")
                }
                Effect::ToDesktopWorker(_) => "to desktop worker".into(),
                Effect::StartSecureDesktopWorker {
                    serial, session, ..
                } => format!("start-secure {serial} in {session}"),
                Effect::StopSecureDesktopWorker => "stop-secure".into(),
                Effect::ToSecureDesktopWorker(Command::DesktopMouse { id, .. }) => {
                    format!("secure-mouse {id}")
                }
                Effect::ToSecureDesktopWorker(Command::DesktopKey { id, .. }) => {
                    format!("secure-key {id}")
                }
                Effect::ToSecureDesktopWorker(_) => "to secure worker".into(),
                Effect::Exit => "exit".into(),
            }));
            log
        }
        fn hello(&mut self) -> Vec<String> {
            self.step(Input::Client(Command::Hello { protocol: PROTOCOL }))
        }
        fn frame(&mut self, serial: u32) -> Vec<String> {
            self.step(Input::Worker(
                serial,
                Event::Frame {
                    width: 1,
                    height: 1,
                    jpeg: vec![],
                },
            ))
        }
        fn key(&mut self, id: u32, key: Key) -> Vec<String> {
            self.step(Input::Client(Command::Key { id, key }))
        }
        fn done(&mut self, serial: u32, id: u32) -> Vec<String> {
            self.step(Input::Worker(serial, Event::KeyDone { id, sent: true }))
        }
        /// 已锁屏、已连上、已经在出画面
        fn showing() -> Self {
            let mut r = Self::new(Console::Locked(1));
            r.step(Input::Connected { caller: Ok(1) });
            assert_eq!(r.hello(), ["hello Ready"]);
            assert_eq!(
                r.step(Input::Client(Command::Start(OPTIONS))),
                ["start 1 in 1"]
            );
            assert_eq!(r.frame(1), ["frame"]);
            r
        }
    }

    const A: Key = Key::Char('a');
    fn enter() -> Key {
        Key::vk(13, Mods::default()).unwrap()
    }

    #[test]
    fn a_key_goes_to_the_worker_and_its_answer_comes_back() {
        let mut r = Rig::showing();
        // 第一个字先记下「有人在打字」，之后不再写盘
        assert_eq!(r.key(1, A), ["save 0", "press 1"]);
        assert_eq!(r.done(1, 1), ["key 1 Sent"]);
        assert_eq!(r.key(2, A), ["press 2"]);
        assert_eq!(r.done(1, 2), ["key 2 Sent"]);
        assert_eq!(r.key(3, enter()), ["save 1", "press 3"]);
    }

    #[test]
    fn unlocking_stops_everything_and_drops_the_key_in_flight() {
        let mut r = Rig::showing();
        r.key(1, enter());
        r.console = Console::Unlocked(1);
        assert_eq!(
            r.step(Input::Tick),
            ["save 0", "key 1 Dropped", "stop", "unavailable NotLocked"]
        );
        // 解锁后到的按键不排队，也不会在下次锁屏时补发
        assert_eq!(r.key(2, A), ["key 2 Dropped"]);
        assert!(r.frame(1).is_empty());
        r.console = Console::Locked(1);
        assert!(r.step(Input::Tick).is_empty());
    }

    #[test]
    fn a_key_arriving_in_the_same_step_as_the_unlock_is_dropped() {
        let mut r = Rig::showing();
        r.console = Console::Unlocked(1);
        assert_eq!(
            r.key(1, A),
            ["key 1 Dropped", "stop", "unavailable NotLocked"]
        );
    }

    #[test]
    fn no_worker_runs_while_unlocked_and_waiting_gives_up() {
        let mut r = Rig::new(Console::Unlocked(1));
        r.step(Input::Connected { caller: Ok(1) });
        r.hello();
        assert!(r.step(Input::Client(Command::Start(OPTIONS))).is_empty());
        assert_eq!(r.key(1, A), ["key 1 Dropped"]);
        r.ms += ARM_MS - 1;
        assert!(r.step(Input::Tick).is_empty());
        r.ms += 1;
        assert_eq!(r.step(Input::Tick), ["unavailable NotLocked"]);
    }

    #[test]
    fn a_lock_notice_that_beats_the_system_flag_still_starts() {
        let mut r = Rig::new(Console::Unlocked(1));
        r.step(Input::Connected { caller: Ok(1) });
        r.hello();
        r.step(Input::Client(Command::Start(OPTIONS)));
        r.ms += 300;
        r.console = Console::Locked(1);
        assert_eq!(r.step(Input::Tick), ["start 1 in 1"]);
    }

    #[test]
    fn login_screen_and_other_peoples_sessions_are_off_limits() {
        for console in [Console::Empty, Console::Locked(2), Console::Unlocked(2)] {
            let mut r = Rig::new(console);
            r.step(Input::Connected { caller: Ok(1) });
            r.hello();
            assert!(r.step(Input::Client(Command::Start(OPTIONS))).is_empty());
        }
        let mut r = Rig::showing();
        r.console = Console::Locked(2);
        assert_eq!(r.step(Input::Tick), ["stop", "unavailable NotLocked"]);
    }

    #[test]
    fn strangers_old_versions_and_out_of_order_callers_are_hung_up() {
        let mut r = Rig::new(Console::Locked(1));
        r.step(Input::Connected {
            caller: Err(HelloStatus::Refused),
        });
        assert_eq!(r.hello(), ["hello Refused", "hangup"]);
        assert_eq!(
            r.step(Input::Client(Command::Start(OPTIONS))),
            ["hangup"],
            "refused callers stay refused"
        );

        r.step(Input::Connected { caller: Ok(1) });
        let old = Command::Hello {
            protocol: PROTOCOL + 1,
        };
        assert_eq!(r.step(Input::Client(old)), ["hello Ready", "hangup"]);
        assert_eq!(r.step(Input::Client(Command::Start(OPTIONS))), ["hangup"]);

        r.step(Input::Connected { caller: Ok(1) });
        assert_eq!(r.key(1, A), ["hangup"], "no hello yet");
    }

    #[test]
    fn one_key_at_a_time_and_only_after_a_picture() {
        let mut r = Rig::new(Console::Locked(1));
        r.step(Input::Connected { caller: Ok(1) });
        r.hello();
        r.step(Input::Client(Command::Start(OPTIONS)));
        assert_eq!(r.key(1, A), ["key 1 Dropped"], "nothing on screen yet");
        r.frame(1);
        r.key(2, A);
        assert_eq!(r.key(3, A), ["key 3 Dropped"]);
        assert!(r.done(1, 9).is_empty(), "answer to a different key");
        assert_eq!(r.done(1, 2), ["key 2 Sent"]);
    }

    #[test]
    fn fourth_guess_is_refused_even_after_reconnecting() {
        let mut r = Rig::showing();
        for id in 1..=3 {
            r.key(id, enter());
            r.done(1, id);
        }
        assert_eq!(r.key(4, A), ["key 4 Limited"]);
        r.step(Input::Disconnected);
        r.step(Input::Connected { caller: Ok(1) });
        r.hello();
        r.step(Input::Client(Command::Start(OPTIONS)));
        r.frame(2);
        assert_eq!(r.key(5, enter()), ["key 5 Limited"]);
        r.ms += 5 * 60_000;
        assert_eq!(r.key(6, enter()), ["save 4", "press 6"]);
    }

    #[test]
    fn a_stuck_worker_is_killed_so_its_key_cannot_land_later() {
        let mut r = Rig::showing();
        r.key(1, A);
        r.ms += KEY_REPLY_MS;
        assert_eq!(
            r.step(Input::Tick),
            ["key 1 Dropped", "stop", "start 2 in 1"]
        );
        assert!(r.done(1, 1).is_empty());
        assert!(r.frame(1).is_empty(), "frames from the old worker");
        assert_eq!(r.frame(2), ["frame"]);
    }

    #[test]
    fn a_worker_that_keeps_dying_ends_in_the_plain_notice() {
        let mut r = Rig::new(Console::Locked(1));
        r.step(Input::Connected { caller: Ok(1) });
        r.hello();
        r.step(Input::Client(Command::Start(OPTIONS)));
        assert_eq!(r.step(Input::WorkerGone(1)), ["stop", "start 2 in 1"]);
        assert!(r.step(Input::WorkerGone(1)).is_empty(), "already replaced");
        assert_eq!(r.step(Input::WorkerGone(2)), ["stop", "start 3 in 1"]);
        assert_eq!(
            r.step(Input::WorkerGone(3)),
            ["stop", "unavailable Capture"]
        );
    }

    #[test]
    fn leaving_or_stopping_takes_the_worker_down() {
        let mut r = Rig::showing();
        assert_eq!(r.step(Input::Client(Command::Stop)), ["stop"]);
        assert!(!r.core.streaming());
        let mut r = Rig::showing();
        assert_eq!(r.step(Input::Disconnected), ["stop"]);
        let mut r = Rig::showing();
        assert_eq!(
            r.step(Input::Client(Command::Start(OPTIONS))),
            ["stop", "start 2 in 1"]
        );
    }

    #[test]
    fn a_guess_that_cannot_be_recorded_is_not_sent() {
        let mut r = Rig::showing();
        r.disk_ok = false;
        for id in 1..=20 {
            let key = if id % 3 == 0 { enter() } else { A };
            let sent = r.key(id, key);
            assert_eq!(sent.last(), Some(&format!("key {id} Dropped")), "{sent:?}");
        }
        r.disk_ok = true;
        assert_eq!(r.key(21, A), ["save 0", "press 21"]);
    }

    #[test]
    fn the_count_survives_a_service_restart() {
        let mut saved = Saved::default();
        let now = Now {
            ms: 1_000_000,
            up_ms: 0,
            console: Console::Locked(1),
        };
        let options = OPTIONS;
        let mut sent = 0;
        // 每次重启都重新连、重新开始、再按一次回车
        for _ in 0..10 {
            let mut core = Core::new(saved);
            let frame = Event::Frame {
                width: 1,
                height: 1,
                jpeg: vec![],
            };
            for input in [
                Input::Connected { caller: Ok(1) },
                Input::Client(Command::Hello { protocol: PROTOCOL }),
                Input::Client(Command::Start(options)),
                Input::Worker(1, frame),
                Input::Client(Command::Key {
                    id: 1,
                    key: enter(),
                }),
            ] {
                let effects = core.step(input, now, &mut |s| {
                    saved = s;
                    true
                });
                sent += effects
                    .iter()
                    .filter(|e| matches!(e, Effect::ToWorker(_)))
                    .count();
            }
        }
        assert_eq!(sent, 3);
    }

    /// 不管对方按什么顺序发什么、系统怎么变，这几条都不许破
    #[test]
    fn random_histories_never_break_the_rules() {
        let mut random = crate::logic::Random(0x9e37_79b9_7f4a_7c15);
        for _ in 0..400 {
            let mut core = Core::new(Saved::default());
            let mut ms = 1_000_000;
            let mut console = Console::Unlocked(1);
            let mut submitted: Vec<u64> = Vec::new();
            for _ in 0..300 {
                ms += random.below(1_500) as u64;
                if random.below(12) == 0 {
                    console = match random.below(6) {
                        0 => Console::Empty,
                        1 => Console::Locked(2),
                        2 => Console::Unlocked(1),
                        _ => Console::Locked(1),
                    };
                }
                if console == Console::Unlocked(1) {
                    submitted.clear();
                }
                let id = random.below(4);
                let serial = core.serial.wrapping_sub(random.below(2));
                let key = if random.below(3) == 0 { enter() } else { A };
                let input = match random.below(12) {
                    0 => Input::Connected {
                        caller: (random.below(4) != 0)
                            .then_some(1)
                            .ok_or(HelloStatus::Refused),
                    },
                    1 => Input::Disconnected,
                    2 | 3 => Input::Client(Command::Hello {
                        protocol: random.below(3) as u16,
                    }),
                    4 => Input::Client(Command::Start(OPTIONS)),
                    5 if random.below(4) == 0 => Input::Client(Command::Stop),
                    6 | 7 => Input::Client(Command::Key { id, key }),
                    8 => Input::Worker(serial, Event::KeyDone { id, sent: true }),
                    9 | 10 => Input::Worker(
                        serial,
                        Event::Frame {
                            width: 1,
                            height: 1,
                            jpeg: vec![],
                        },
                    ),
                    11 if random.below(8) == 0 => Input::WorkerGone(serial),
                    _ => Input::Tick,
                };
                let trusted = matches!(core.peer, Peer::Ready(1));
                for effect in core.step(
                    input,
                    Now {
                        ms,
                        up_ms: ms,
                        console,
                    },
                    &mut |_| true,
                ) {
                    match effect {
                        Effect::ToWorker(Command::Key { key, .. }) => {
                            assert!(trusted && console == Console::Locked(1));
                            if key == enter() {
                                submitted.push(ms);
                            }
                        }
                        Effect::ToWorker(_) => panic!("only keys go to a running worker"),
                        Effect::Send(Event::Frame { .. }) | Effect::StartWorker { .. } => {
                            assert!(trusted && console == Console::Locked(1));
                        }
                        _ => {}
                    }
                }
                let recent = submitted.iter().filter(|&&t| ms - t < 5 * 60_000).count();
                assert!(recent <= 3, "{recent} guesses within one cooldown");
            }
        }
    }

    #[test]
    fn leaves_soon_after_ensocode_is_gone_and_takes_the_worker_along() {
        let mut r = Rig::showing();
        r.ms += 60 * 60_000;
        assert!(
            r.step(Input::Tick).is_empty(),
            "stays while EnsoCode is there"
        );
        assert_eq!(r.step(Input::Disconnected), ["stop"]);
        r.ms += ALONE_MS - 1;
        assert!(r.step(Input::Tick).is_empty());
        r.ms += 1;
        assert_eq!(r.step(Input::Tick), ["exit"]);
    }

    #[test]
    fn a_short_break_does_not_end_it() {
        let mut r = Rig::showing();
        for _ in 0..5 {
            r.step(Input::Disconnected);
            r.ms += ALONE_MS - 1;
            r.step(Input::Connected { caller: Ok(1) });
            assert_eq!(r.hello(), ["hello Ready"]);
            r.ms += ALONE_MS;
            assert!(r.step(Input::Tick).is_empty());
        }
    }

    #[test]
    fn started_by_hand_or_kept_busy_by_strangers_it_still_leaves() {
        let mut r = Rig::new(Console::Unlocked(1));
        r.ms += ALONE_MS - 1;
        assert!(r.step(Input::Tick).is_empty());
        r.ms += 1;
        assert_eq!(r.step(Input::Tick), ["exit"]);

        let mut r = Rig::new(Console::Locked(1));
        r.step(Input::Tick);
        let mut left = false;
        for _ in 0..ALONE_MS / 1_000 {
            r.step(Input::Connected {
                caller: Err(HelloStatus::Refused),
            });
            r.hello();
            r.step(Input::Disconnected);
            r.step(Input::Connected { caller: Ok(1) });
            r.ms += 1_000;
            left |= r.step(Input::Disconnected).contains(&"exit".to_string());
        }
        assert!(left);
    }

    #[test]
    fn desktop_input_starts_worker_only_while_unlocked_and_stops_on_lock_or_idle() {
        let mouse = Command::DesktopMouse {
            id: 1,
            x: 100,
            y: 200,
            flags: 0x0002,
            data: 0,
        };
        let key = Command::DesktopKey {
            id: 2,
            vk: 0x41,
            scan: 0x1e,
            flags: 0,
        };
        // 锁屏状态下拒绝解锁桌面输入，不启动 desktop-worker
        let mut locked = Rig::new(Console::Locked(1));
        locked.step(Input::Connected { caller: Ok(1) });
        assert_eq!(locked.hello(), ["hello Ready"]);
        assert_eq!(locked.step(Input::Client(mouse)), ["desktop 1 false"]);

        // 解锁状态下按需拉起 desktop-worker，回传结果；锁屏或空闲 30s 自动停掉
        let mut r = Rig::new(Console::Unlocked(1));
        r.step(Input::Connected { caller: Ok(1) });
        assert_eq!(r.hello(), ["hello Ready"]);
        assert_eq!(
            r.step(Input::Client(mouse)),
            ["start-desktop 1 in 1", "desktop-mouse 1"]
        );
        assert_eq!(
            r.step(Input::DesktopWorker(
                1,
                Event::DesktopInputDone { id: 1, sent: true }
            )),
            ["desktop 1 true"]
        );
        // 复用同一个 desktop-worker
        assert_eq!(r.step(Input::Client(key)), ["desktop-key 2"]);
        // 锁屏立即终止 desktop-worker 并退回未完成请求
        r.console = Console::Locked(1);
        assert_eq!(r.step(Input::Tick), ["desktop 2 false", "stop-desktop"]);

        // 空闲 30s 自动回收
        r.console = Console::Unlocked(1);
        assert_eq!(
            r.step(Input::Client(mouse)),
            ["start-desktop 2 in 1", "desktop-mouse 1"]
        );
        assert_eq!(
            r.step(Input::DesktopWorker(
                2,
                Event::DesktopInputDone { id: 1, sent: true }
            )),
            ["desktop 1 true"]
        );
        r.ms += DESKTOP_IDLE_MS;
        assert_eq!(r.step(Input::Tick), ["stop-desktop"]);
    }

    #[test]
    fn secure_desktop_streams_and_routes_input_while_unlocked_and_stops_on_inactive_or_lock() {
        let mouse = Command::DesktopMouse {
            id: 11,
            x: 500,
            y: 400,
            flags: 0x0002,
            data: 0,
        };
        // 锁屏时不能进入 UAC 安全桌面模式
        let mut locked = Rig::new(Console::Locked(1));
        locked.step(Input::Connected { caller: Ok(1) });
        assert_eq!(locked.hello(), ["hello Ready"]);
        assert_eq!(
            locked.step(Input::Client(Command::StartSecureDesktop(OPTIONS))),
            ["secure-inactive"]
        );

        let mut r = Rig::new(Console::Unlocked(1));
        r.step(Input::Connected { caller: Ok(1) });
        assert_eq!(r.hello(), ["hello Ready"]);
        assert_eq!(
            r.step(Input::Client(Command::StartSecureDesktop(OPTIONS))),
            ["start-secure 1 in 1"]
        );
        // 收到安全桌面帧后转发给 EnsoCode
        assert_eq!(
            r.step(Input::SecureDesktopWorker(
                1,
                Event::Frame {
                    width: 1920,
                    height: 1080,
                    jpeg: vec![0xff, 0xd8],
                }
            )),
            ["frame"]
        );
        // 鼠键注入路由给 secure-desktop-worker
        assert_eq!(r.step(Input::Client(mouse)), ["secure-mouse 11"]);
        assert_eq!(
            r.step(Input::SecureDesktopWorker(
                1,
                Event::DesktopInputDone { id: 11, sent: true }
            )),
            ["desktop 11 true"]
        );
        // UAC 退出后停止 worker 并通知 EnsoCode
        assert_eq!(
            r.step(Input::SecureDesktopWorker(1, Event::SecureDesktopInactive)),
            ["stop-secure", "secure-inactive"]
        );

        // 锁屏时强制终止安全桌面 worker 并退回未完成输入
        assert_eq!(
            r.step(Input::Client(Command::StartSecureDesktop(OPTIONS))),
            ["start-secure 2 in 1"]
        );
        assert_eq!(r.step(Input::Client(mouse)), ["secure-mouse 11"]);
        r.console = Console::Locked(1);
        assert_eq!(
            r.step(Input::Tick),
            ["desktop 11 false", "stop-secure", "secure-inactive"]
        );
    }
}
