//! 服务进程：听管道、管 worker。要不要做由 `logic::core` 决定，这里只照做。

use super::pipe::Pipe;
use super::spawn::{self, DesktopWorker, SecureDesktopWorker, Worker};
use super::{caller, log, pwstr, session, setup, wide, Access};
use crate::logic::cli::EXIT_FAILED;
use crate::logic::core::{Core, Effect, Input, Now};
use crate::logic::protocol::{Command, HelloStatus, MAX_COMMAND};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, sync_channel, RecvTimeoutError, Sender, SyncSender};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows::core::PWSTR;
use windows::Win32::Foundation::{ERROR_CALL_NOT_IMPLEMENTED, NO_ERROR};
use windows::Win32::System::Services::{
    RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW,
    SERVICE_ACCEPT_SESSIONCHANGE, SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP,
    SERVICE_CONTROL_INTERROGATE, SERVICE_CONTROL_SESSIONCHANGE, SERVICE_CONTROL_SHUTDOWN,
    SERVICE_CONTROL_STOP, SERVICE_RUNNING, SERVICE_STATUS, SERVICE_STATUS_CURRENT_STATE,
    SERVICE_STATUS_HANDLE, SERVICE_STOPPED, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
};

pub const SERVICE_NAME: &str = "EnsoCodeLockScreen";

/// 这个前缀下只有管理员能建管道，普通程序没法先占住名字来骗 EnsoCode 把密码发给它
const PIPE_NAME: &str = r"\\.\pipe\ProtectedPrefix\Administrators\EnsoCode\LockScreen";

/// 只有安装时的那个用户能连，而且不能再建同名实例（少了 0x4 这一位）；沙盒和低完整性程序不行。
/// 属主写明 SYSTEM：普通程序建的管道冒充不了这个属主，EnsoCode 发东西前会核对它。
fn pipe_access(user: &str) -> String {
    format!("O:SYD:P(A;;GA;;;SY)(A;;0x12019b;;;{user})S:(ML;;NWNR;;;ME)")
}
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);

pub enum Message {
    Core(Input),
    /// 处理完再回信，免得发给上一位的内容落到下一位手里
    Gone(Sender<()>),
    /// 只用来叫醒主循环；停不停看 STOPPING，这样队列再长也能马上停
    Stop,
}

/// 有上限：对方发得再快，也只是卡住它自己的那条读线程
const INBOX_SIZE: usize = 32;
static INBOX: OnceLock<SyncSender<Message>> = OnceLock::new();
static STOPPING: AtomicBool = AtomicBool::new(false);

pub fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

pub fn dispatch() -> i32 {
    let mut name = wide(SERVICE_NAME);
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: pwstr(&mut name),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    match unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) } {
        Ok(()) => 0,
        Err(_) => EXIT_FAILED,
    }
}

unsafe extern "system" fn on_control(
    control: u32,
    _kind: u32,
    _data: *mut c_void,
    _context: *mut c_void,
) -> u32 {
    let message = match control {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
            STOPPING.store(true, Ordering::SeqCst);
            Message::Stop
        }
        SERVICE_CONTROL_SESSIONCHANGE => Message::Core(Input::Tick),
        SERVICE_CONTROL_INTERROGATE => return NO_ERROR.0,
        _ => return ERROR_CALL_NOT_IMPLEMENTED.0,
    };
    // 队列满时主循环本来就醒着，不用等
    if let Some(inbox) = INBOX.get() {
        let _ = inbox.try_send(message);
    }
    NO_ERROR.0
}

fn report(handle: SERVICE_STATUS_HANDLE, state: SERVICE_STATUS_CURRENT_STATE, exit: u32) {
    let status = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: if state == SERVICE_RUNNING {
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN | SERVICE_ACCEPT_SESSIONCHANGE
        } else {
            0
        },
        dwWin32ExitCode: exit,
        ..Default::default()
    };
    let _ = unsafe { SetServiceStatus(handle, &status) };
}

unsafe extern "system" fn service_main(_argc: u32, _argv: *mut PWSTR) {
    let (inbox, messages) = sync_channel(INBOX_SIZE);
    let _ = INBOX.set(inbox.clone());
    let name = wide(SERVICE_NAME);
    let Ok(handle) =
        RegisterServiceCtrlHandlerExW(windows::core::PCWSTR(name.as_ptr()), Some(on_control), None)
    else {
        return;
    };
    // 名字被人占着时 listen 会失败，服务就此退出，不会去连别人的管道
    let pipe = setup::registered_user()
        .ok_or_else(|| windows::Win32::Foundation::E_FAIL.into())
        .and_then(|user| Access::new(&pipe_access(&user)))
        .and_then(|a| Pipe::listen(PIPE_NAME, &a));
    let pipe = match pipe {
        Ok(pipe) => Arc::new(pipe),
        Err(e) => {
            log(&format!("cannot create the pipe: {:#x}", e.code().0));
            report(handle, SERVICE_STOPPED, super::win32(&e).max(1));
            return;
        }
    };
    let listener = pipe.clone();
    let to_loop = inbox.clone();
    std::thread::spawn(move || listen(&listener, &to_loop));
    report(handle, SERVICE_RUNNING, 0);
    log(&format!("running {}", env!("CARGO_PKG_VERSION")));

    let mut core = Core::new(setup::load_attempts());
    let mut worker: Option<Worker> = None;
    let mut desktop_worker: Option<DesktopWorker> = None;
    let mut secure_desktop_worker: Option<SecureDesktopWorker> = None;
    let mut failed_start: Option<u32> = None;
    let mut failed_desktop_start: Option<u32> = None;
    let mut failed_secure_start: Option<u32> = None;
    let started = Instant::now();
    'serve: while !STOPPING.load(Ordering::SeqCst) {
        // 会话变化有通知；在出画面时另外勤查，解锁标志与通知谁先到不一定
        let wait = Duration::from_millis(
            match (
                core.streaming() || core.secure_desktop_active(),
                core.desktop_active(),
                core.alone(),
            ) {
                (true, _, _) => 100,
                (_, true, _) => 1_000,
                (_, _, true) => 500,
                _ => 5_000,
            },
        );
        let (input, gone) = match (
            failed_start.take(),
            failed_desktop_start.take(),
            failed_secure_start.take(),
        ) {
            (Some(serial), _, _) => (Input::WorkerGone(serial), None),
            (_, Some(serial), _) => (Input::DesktopWorkerGone(serial), None),
            (_, _, Some(serial)) => (Input::SecureDesktopWorkerGone(serial), None),
            (None, None, None) => match messages.recv_timeout(wait) {
                Ok(Message::Core(input)) => (input, None),
                Ok(Message::Gone(ack)) => (Input::Disconnected, Some(ack)),
                Err(RecvTimeoutError::Timeout) => (Input::Tick, None),
                Ok(Message::Stop) | Err(RecvTimeoutError::Disconnected) => break,
            },
        };
        let now = Now {
            ms: unix_ms(),
            up_ms: started.elapsed().as_millis() as u64,
            console: session::console(),
        };
        for effect in core.step(input, now, &mut setup::save_attempts) {
            match effect {
                Effect::Send(event) => pipe.write(&event.encode()),
                Effect::Hangup => pipe.close(),
                Effect::StopWorker => worker = None,
                Effect::StopDesktopWorker => desktop_worker = None,
                Effect::StopSecureDesktopWorker => secure_desktop_worker = None,
                Effect::Exit => {
                    log("EnsoCode is gone");
                    break 'serve;
                }
                Effect::ToWorker(command) => {
                    if let Some(worker) = &worker {
                        worker.send(command);
                    }
                }
                Effect::ToDesktopWorker(command) => {
                    if let Some(dw) = &desktop_worker {
                        dw.send(command);
                    }
                }
                Effect::ToSecureDesktopWorker(command) => {
                    if let Some(sw) = &secure_desktop_worker {
                        sw.send(command);
                    }
                }
                Effect::StartWorker {
                    serial,
                    session,
                    options,
                } => match spawn::start(serial, session, options, inbox.clone()) {
                    Ok(started) => worker = Some(started),
                    Err(e) => {
                        log(&format!("cannot start the worker: {:#x}", e.code().0));
                        failed_start = Some(serial);
                    }
                },
                Effect::StartDesktopWorker { serial, session } => {
                    match spawn::start_desktop(serial, session, inbox.clone()) {
                        Ok(started) => desktop_worker = Some(started),
                        Err(e) => {
                            log(&format!(
                                "cannot start the desktop worker: {:#x}",
                                e.code().0
                            ));
                            failed_desktop_start = Some(serial);
                        }
                    }
                }
                Effect::StartSecureDesktopWorker {
                    serial,
                    session,
                    options,
                } => match spawn::start_secure_desktop(serial, session, options, inbox.clone()) {
                    Ok(started) => secure_desktop_worker = Some(started),
                    Err(e) => {
                        log(&format!(
                            "cannot start the secure desktop worker: {:#x}",
                            e.code().0
                        ));
                        failed_secure_start = Some(serial);
                    }
                },
            }
        }
        if let Some(ack) = gone {
            let _ = ack.send(());
        }
    }
    drop(secure_desktop_worker);
    drop(desktop_worker);
    drop(worker);
    log("stopped");
    report(handle, SERVICE_STOPPED, 0);
}

fn listen(pipe: &Pipe, inbox: &SyncSender<Message>) {
    loop {
        if pipe.accept(None).is_err() {
            pipe.recycle();
            std::thread::sleep(Duration::from_millis(200));
            continue;
        }
        let caller = pipe
            .client_pid()
            .ok_or(HelloStatus::Refused)
            .and_then(caller::verify);
        if caller.is_err() {
            log("refused a caller");
        }
        if inbox
            .send(Message::Core(Input::Connected { caller }))
            .is_err()
        {
            return;
        }
        let mut limit = Some(HELLO_TIMEOUT);
        while let Some(command) = pipe
            .read(MAX_COMMAND, limit)
            .and_then(|body| Command::decode(&body))
        {
            limit = None;
            if inbox.send(Message::Core(Input::Client(command))).is_err() {
                return;
            }
        }
        // 断开会丢掉对方还没读的内容，给它一点时间读完「拒绝」
        std::thread::sleep(Duration::from_millis(200));
        let (ack, done) = channel();
        if inbox.send(Message::Gone(ack)).is_err() || done.recv().is_err() {
            return;
        }
        pipe.recycle();
    }
}
