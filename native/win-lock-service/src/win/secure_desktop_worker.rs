//! 用户会话里绑定 winsta0\Winlogon 的 SYSTEM 进程：在解锁状态弹 UAC 安全桌面时抓画面并转发鼠键。
//! 离开 Winlogon 或锁屏即发送 SecureDesktopInactive 并退出。

use super::capture::Camera;
use super::desktop_worker::{send_key, send_mouse};
use super::pipe::Pipe;
use super::{log, session};
use crate::logic::cli::EXIT_FAILED;
use crate::logic::core::Console;
use crate::logic::gate::Desk;
use crate::logic::image::Picture;
use crate::logic::protocol::{Command, Event, StreamOptions, MAX_COMMAND};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

const FRAME_EVERY: Duration = Duration::from_millis(40);
const MAX_CMD_WAIT: Duration = Duration::from_millis(16);
const REPEAT_AFTER: Duration = Duration::from_secs(1);
const START_TIMEOUT: Duration = Duration::from_secs(5);
const ENTER_GRACE: Duration = Duration::from_millis(1_500);
const MAX_FAILURES: u32 = 15;

struct SecureWorker {
    pipe: Arc<Pipe>,
    commands: Receiver<Command>,
    options: StreamOptions,
    session: u32,
    started: Instant,
    ever_active: bool,
    shown: Option<(Picture, Vec<u8>)>,
    sent_at: Option<Instant>,
    failures: u32,
}

#[derive(PartialEq)]
enum Next {
    Rebind,
    Quit,
}

pub fn main(pipe_name: &str) -> i32 {
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let (Ok(pipe), Some(session)) = (
        Pipe::connect(pipe_name).map(Arc::new),
        session::of_process(std::process::id()),
    ) else {
        return EXIT_FAILED;
    };
    let Some(Command::StartSecureDesktop(options)) = pipe
        .read(MAX_COMMAND, Some(START_TIMEOUT))
        .and_then(|b| Command::decode(&b))
    else {
        return EXIT_FAILED;
    };
    let (tx, commands) = channel();
    let reader_pipe = pipe.clone();
    std::thread::spawn(move || {
        while let Some(cmd) = reader_pipe
            .read(MAX_COMMAND, None)
            .and_then(|b| Command::decode(&b))
        {
            if tx.send(cmd).is_err() {
                break;
            }
        }
    });
    let mut worker = SecureWorker {
        pipe: pipe.clone(),
        commands,
        options,
        session,
        started: Instant::now(),
        ever_active: false,
        shown: None,
        sent_at: None,
        failures: 0,
    };
    loop {
        let next = std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    if session::bind_thread() {
                        worker.serve()
                    } else {
                        worker.failed("cannot bind to secure desktop")
                    }
                })
                .join()
        });
        if !matches!(next, Ok(Next::Rebind)) {
            pipe.write(&Event::SecureDesktopInactive.encode());
            return 0;
        }
    }
}

impl SecureWorker {
    fn secure_active(&self) -> bool {
        session::console() == Console::Unlocked(self.session)
            && session::input_desk() == Some(Desk::Winlogon)
    }

    fn failed(&mut self, what: &str) -> Next {
        self.failures += 1;
        if self.failures >= MAX_FAILURES {
            log(&format!("secure-desktop giving up: {what}"));
            return Next::Quit;
        }
        std::thread::sleep(Duration::from_millis(80));
        Next::Rebind
    }

    /// 处理一条控制指令；返回 false 表示请求退出 worker
    fn handle_command(&self, cmd: Command, active: bool) -> bool {
        match cmd {
            Command::DesktopMouse {
                id,
                x,
                y,
                flags,
                data,
            } => {
                let sent = active && send_mouse(x, y, flags, data);
                self.pipe
                    .write(&Event::DesktopInputDone { id, sent }.encode());
                true
            }
            Command::DesktopKey {
                id,
                vk,
                scan,
                flags,
            } => {
                let sent = active && send_key(vk, scan, flags);
                self.pipe
                    .write(&Event::DesktopInputDone { id, sent }.encode());
                true
            }
            Command::StopSecureDesktop => false,
            _ => true,
        }
    }

    fn serve(&mut self) -> Next {
        let mut camera = Camera::new(self.options);
        let mut next_frame = Instant::now();
        loop {
            let wait = next_frame
                .saturating_duration_since(Instant::now())
                .min(MAX_CMD_WAIT);
            let first = match self.commands.recv_timeout(wait) {
                Ok(cmd) => Some(cmd),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return Next::Quit,
            };
            let active = self.secure_active();
            if active {
                self.ever_active = true;
            }
            if let Some(cmd) = first {
                if !self.handle_command(cmd, active) {
                    return Next::Quit;
                }
                while let Ok(cmd) = self.commands.try_recv() {
                    if !self.handle_command(cmd, active) {
                        return Next::Quit;
                    }
                }
            }
            if !active {
                if self.ever_active || self.started.elapsed() >= ENTER_GRACE {
                    return Next::Quit;
                }
                continue;
            }
            if session::look(self.session).bound != Some(Desk::Winlogon) {
                return Next::Rebind;
            }
            if Instant::now() < next_frame {
                continue;
            }
            next_frame = Instant::now() + FRAME_EVERY;
            match camera.shoot() {
                Ok(picture) => {
                    self.failures = 0;
                    self.show(picture);
                }
                Err(e) => {
                    let what = format!("secure-desktop capture failed: {:#x}", e.code().0);
                    if self.failed(&what) == Next::Quit {
                        return Next::Quit;
                    }
                }
            }
        }
    }

    fn show(&mut self, picture: Option<Picture>) {
        let same = match (&picture, &self.shown) {
            (Some(new), Some((old, _))) => new == old,
            (None, Some(_)) => true,
            (Some(_), None) => false,
            (None, None) => return,
        };
        if same && self.sent_at.is_some_and(|t| t.elapsed() < REPEAT_AFTER) {
            return;
        }
        if let Some(new) = picture.filter(|_| !same) {
            let Some(jpeg) = new.jpeg(self.options.quality) else {
                return;
            };
            self.shown = Some((new, jpeg));
        }
        if !self.secure_active() {
            self.shown = None;
            return;
        }
        if let Some((picture, jpeg)) = &self.shown {
            let frame = Event::Frame {
                width: picture.width,
                height: picture.height,
                jpeg: jpeg.clone(),
            };
            self.pipe.write(&frame.encode());
            self.sent_at = Some(Instant::now());
        }
    }
}
