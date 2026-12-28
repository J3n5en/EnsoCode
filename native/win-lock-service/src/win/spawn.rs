//! 在用户会话里起一个 SYSTEM worker。服务自己在 0 号会话，碰不到用户的屏幕。

use super::pipe::Pipe;
use super::service::Message;
use super::{pwstr, setup, wide, Access, Handle};
use crate::logic::core::Input;
use crate::logic::protocol::{Command, Event, StreamOptions, MAX_FRAME};
use std::sync::mpsc::{channel, Sender, SyncSender};
use std::sync::Arc;
use std::time::Duration;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{E_FAIL, HANDLE};
use windows::Win32::Security::{
    DuplicateTokenEx, SecurityImpersonation, SetTokenInformation, TokenPrimary, TokenSessionId,
    TokenUIAccess, TOKEN_ALL_ACCESS, TOKEN_INFORMATION_CLASS,
};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, OpenProcessToken, ResumeThread, TerminateProcess,
    CREATE_NO_WINDOW, CREATE_SUSPENDED, PROCESS_INFORMATION, STARTUPINFOW,
};

const START_TIMEOUT: Duration = Duration::from_secs(5);

pub struct Worker {
    pipe: Arc<Pipe>,
    /// 关掉就连同 worker 一起杀掉；服务崩溃时系统会替我们关
    _job: Handle,
}

impl Worker {
    pub fn send(&self, command: Command) {
        self.pipe.write(&command.encode());
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.pipe.close();
    }
}

pub struct DesktopWorker {
    pipe: Arc<Pipe>,
    tx: Sender<Command>,
    /// 关掉就连同 desktop-worker 一起杀掉；服务崩溃时系统会替我们关
    _job: Handle,
}

impl DesktopWorker {
    pub fn send(&self, command: Command) {
        let _ = self.tx.send(command);
    }
}

impl Drop for DesktopWorker {
    fn drop(&mut self) {
        self.pipe.close();
    }
}

pub fn start_desktop(
    serial: u32,
    session: u32,
    events: SyncSender<Message>,
) -> windows::core::Result<DesktopWorker> {
    let name = format!(
        r"\\.\pipe\ProtectedPrefix\Administrators\EnsoCode\DesktopInputWorker-{}-{serial}",
        std::process::id()
    );
    let pipe = Arc::new(Pipe::listen(&name, &Access::new("D:P(A;;GA;;;SY)")?)?);
    let job = job()?;
    let pid = launch_mode(&job, session, &name, "desktop-worker", r"winsta0\Default")?;
    let (tx, rx) = channel::<Command>();
    let theirs = pipe.clone();
    std::thread::spawn(move || {
        let ready = theirs.accept(Some(START_TIMEOUT)).is_ok() && theirs.client_pid() == Some(pid);
        if ready {
            let writer_pipe = theirs.clone();
            std::thread::spawn(move || {
                while let Ok(cmd) = rx.recv() {
                    writer_pipe.write(&cmd.encode());
                }
            });
            while let Some(event) = theirs
                .read(MAX_FRAME, None)
                .and_then(|body| Event::decode_from_worker(&body))
            {
                if events
                    .send(Message::Core(Input::DesktopWorker(serial, event)))
                    .is_err()
                {
                    return;
                }
            }
        }
        let _ = events.send(Message::Core(Input::DesktopWorkerGone(serial)));
    });
    Ok(DesktopWorker {
        pipe,
        tx,
        _job: job,
    })
}

pub struct SecureDesktopWorker {
    pipe: Arc<Pipe>,
    tx: Sender<Command>,
    /// 关掉就连同 secure-desktop-worker 一起杀掉
    _job: Handle,
}

impl SecureDesktopWorker {
    pub fn send(&self, command: Command) {
        let _ = self.tx.send(command);
    }
}

impl Drop for SecureDesktopWorker {
    fn drop(&mut self) {
        self.pipe.close();
    }
}

pub fn start_secure_desktop(
    serial: u32,
    session: u32,
    options: StreamOptions,
    events: SyncSender<Message>,
) -> windows::core::Result<SecureDesktopWorker> {
    let name = format!(
        r"\\.\pipe\ProtectedPrefix\Administrators\EnsoCode\SecureDesktopWorker-{}-{serial}",
        std::process::id()
    );
    let pipe = Arc::new(Pipe::listen(&name, &Access::new("D:P(A;;GA;;;SY)")?)?);
    let job = job()?;
    let pid = launch_mode(
        &job,
        session,
        &name,
        "secure-desktop-worker",
        r"winsta0\Winlogon",
    )?;
    let (tx, rx) = channel::<Command>();
    let theirs = pipe.clone();
    std::thread::spawn(move || {
        let ready = theirs.accept(Some(START_TIMEOUT)).is_ok() && theirs.client_pid() == Some(pid);
        if ready {
            theirs.write(&Command::StartSecureDesktop(options).encode());
            let writer_pipe = theirs.clone();
            std::thread::spawn(move || {
                while let Ok(cmd) = rx.recv() {
                    writer_pipe.write(&cmd.encode());
                }
            });
            while let Some(event) = theirs
                .read(MAX_FRAME, None)
                .and_then(|body| Event::decode_from_worker(&body))
            {
                if events
                    .send(Message::Core(Input::SecureDesktopWorker(serial, event)))
                    .is_err()
                {
                    return;
                }
            }
        }
        let _ = events.send(Message::Core(Input::SecureDesktopWorkerGone(serial)));
    });
    Ok(SecureDesktopWorker {
        pipe,
        tx,
        _job: job,
    })
}

pub fn start(
    serial: u32,
    session: u32,
    options: StreamOptions,
    events: SyncSender<Message>,
) -> windows::core::Result<Worker> {
    // 匿名管道的句柄不能跨会话继承，所以用只有 SYSTEM 能开的命名管道
    let name = format!(
        r"\\.\pipe\ProtectedPrefix\Administrators\EnsoCode\LockScreenWorker-{}-{serial}",
        std::process::id()
    );
    let pipe = Arc::new(Pipe::listen(&name, &Access::new("D:P(A;;GA;;;SY)")?)?);
    let job = job()?;
    let pid = launch(&job, session, &name)?;
    let theirs = pipe.clone();
    std::thread::spawn(move || {
        let ready = theirs.accept(Some(START_TIMEOUT)).is_ok() && theirs.client_pid() == Some(pid);
        if ready {
            theirs.write(&Command::Start(options).encode());
            while let Some(event) = theirs
                .read(MAX_FRAME, None)
                .and_then(|body| Event::decode_from_worker(&body))
            {
                if events
                    .send(Message::Core(Input::Worker(serial, event)))
                    .is_err()
                {
                    return;
                }
            }
        }
        let _ = events.send(Message::Core(Input::WorkerGone(serial)));
    });
    Ok(Worker { pipe, _job: job })
}

fn job() -> windows::core::Result<Handle> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    unsafe {
        let job = Handle(CreateJobObjectW(None, PCWSTR::null())?);
        SetInformationJobObject(
            job.raw(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        )?;
        Ok(job)
    }
}

fn token_for(session: u32) -> windows::core::Result<Handle> {
    unsafe {
        let mut mine = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut mine)?;
        let mine = Handle(mine);
        let mut copy = HANDLE::default();
        DuplicateTokenEx(
            mine.raw(),
            TOKEN_ALL_ACCESS,
            None,
            SecurityImpersonation,
            TokenPrimary,
            &mut copy,
        )?;
        let copy = Handle(copy);
        let set = |class: TOKEN_INFORMATION_CLASS, value: u32| {
            SetTokenInformation(copy.raw(), class, (&raw const value).cast(), 4)
        };
        set(TokenSessionId, session)?;
        set(TokenUIAccess, 1)?;
        Ok(copy)
    }
}

fn launch(job: &Handle, session: u32, pipe: &str) -> windows::core::Result<u32> {
    launch_mode(job, session, pipe, "worker", r"winsta0\Winlogon")
}

fn launch_mode(
    job: &Handle,
    session: u32,
    pipe: &str,
    subcommand: &str,
    desktop_name: &str,
) -> windows::core::Result<u32> {
    let exe = setup::install_exe()?;
    let token = token_for(session)?;
    let app = wide(&exe);
    let mut command = wide(format!("\"{}\" {subcommand} {pipe}", exe.display()));
    let mut desktop = wide(desktop_name);
    let startup = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        lpDesktop: pwstr(&mut desktop),
        ..Default::default()
    };
    let mut started = PROCESS_INFORMATION::default();
    unsafe {
        CreateProcessAsUserW(
            Some(token.raw()),
            PCWSTR(app.as_ptr()),
            Some(pwstr(&mut command)),
            None,
            None,
            false,
            CREATE_NO_WINDOW | CREATE_SUSPENDED,
            None,
            PCWSTR::null(),
            &startup,
            &mut started,
        )?;
        let thread = Handle(started.hThread);
        let process = Handle(started.hProcess);
        if let Err(e) = AssignProcessToJobObject(job.raw(), process.raw()) {
            let _ = TerminateProcess(process.raw(), 1);
            return Err(e);
        }
        if ResumeThread(thread.raw()) == u32::MAX {
            return Err(E_FAIL.into());
        }
    }
    Ok(started.dwProcessId)
}
