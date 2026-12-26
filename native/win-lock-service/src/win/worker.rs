//! 用户会话里的 SYSTEM 进程：截锁屏、送按键。解锁就退出。

use super::capture::Camera;
use super::pipe::Pipe;
use super::{input, log, session};
use crate::logic::cli::EXIT_FAILED;
use crate::logic::gate::{Gate, Verdict};
use crate::logic::image::Picture;
use crate::logic::keys::Key;
use crate::logic::protocol::{Command, Event, StreamOptions, MAX_COMMAND};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

const FRAME_EVERY: Duration = Duration::from_millis(333);
/// 画面没变也隔这么久重发一次，手机才知道没断
const REPEAT_AFTER: Duration = Duration::from_secs(1);
/// 比服务等回信的时间短：迟到的按键宁可丢掉
const KEY_MAX_AGE: Duration = Duration::from_millis(1_000);
const START_TIMEOUT: Duration = Duration::from_secs(5);
/// 连续这么多次截不到或绑不上桌面就退出，由服务决定重启还是放弃
const MAX_FAILURES: u32 = 15;

struct Press {
    id: u32,
    key: Key,
    at: Instant,
}

struct Worker {
    pipe: Arc<Pipe>,
    keys: Receiver<Press>,
    options: StreamOptions,
    session: u32,
    started: Instant,
    gate: Gate,
    /// 换桌面时手里的那个键，绑好新桌面再送
    held: Option<Press>,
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
    let read = |limit| {
        pipe.read(MAX_COMMAND, limit)
            .and_then(|b| Command::decode(&b))
    };
    let Some(Command::Start(options)) = read(Some(START_TIMEOUT)) else {
        return EXIT_FAILED;
    };
    let (send_key, keys) = channel();
    let commands = pipe.clone();
    std::thread::spawn(move || {
        while let Some(Command::Key { id, key }) = commands
            .read(MAX_COMMAND, None)
            .and_then(|b| Command::decode(&b))
        {
            let at = Instant::now();
            if send_key.send(Press { id, key, at }).is_err() {
                break;
            }
        }
    });
    let mut worker = Worker {
        pipe: pipe.clone(),
        keys,
        options,
        session,
        started: Instant::now(),
        gate: Gate::default(),
        held: None,
        shown: None,
        sent_at: None,
        failures: 0,
    };
    loop {
        // 一个桌面一个线程
        let next = std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    if session::bind_thread() {
                        worker.serve()
                    } else {
                        worker.failed("cannot bind to the input desktop")
                    }
                })
                .join()
        });
        if !matches!(next, Ok(Next::Rebind)) {
            return 0;
        }
    }
}

impl Worker {
    fn verdict(&mut self) -> Verdict {
        let now = self.started.elapsed().as_millis() as u64;
        self.gate.check(now, session::look(self.session))
    }

    fn failed(&mut self, what: &str) -> Next {
        self.failures += 1;
        if self.failures >= MAX_FAILURES {
            log(&format!("giving up: {what}"));
            return Next::Quit;
        }
        std::thread::sleep(Duration::from_millis(100));
        Next::Rebind
    }

    fn serve(&mut self) -> Next {
        log(&format!(
            "on desktop {:?}",
            session::look(self.session).bound
        ));
        let mut camera = Camera::new(self.options);
        let mut next_frame = Instant::now();
        loop {
            let press = match self.held.take() {
                Some(press) => Some(press),
                None => match self.keys.recv_timeout(Duration::from_millis(20)) {
                    Ok(press) => Some(press),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => return Next::Quit,
                },
            };
            let verdict = self.verdict();
            if let Some(press) = press {
                if verdict == Verdict::Rebind {
                    self.held = Some(press);
                } else {
                    let sent = verdict == Verdict::Act && self.press(&press);
                    let done = Event::KeyDone { id: press.id, sent };
                    self.pipe.write(&done.encode());
                }
            }
            match verdict {
                Verdict::Ended => {
                    log("no longer locked");
                    return Next::Quit;
                }
                Verdict::Rebind => return Next::Rebind,
                Verdict::Hold => continue,
                Verdict::Act => {}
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
                    let what = format!("cannot capture: {:#x}", e.code().0);
                    if self.failed(&what) == Next::Quit {
                        return Next::Quit;
                    }
                }
            }
        }
    }

    fn press(&mut self, press: &Press) -> bool {
        let inputs = input::plan(press.key);
        // 紧挨着送出再查一次
        press.at.elapsed() < KEY_MAX_AGE && self.verdict() == Verdict::Act && input::send(&inputs)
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
        // 截图期间可能已经解锁，那张图里是用户的桌面
        if self.verdict() != Verdict::Act {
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
