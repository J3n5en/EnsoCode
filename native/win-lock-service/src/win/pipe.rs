//! 命名管道。一条管道同时要读和写，所以用重叠 I/O：同步句柄上读会挡住写。

use super::{wide, win32, Access, Handle};
use std::time::Duration;
use windows::core::{Result, PCWSTR};
use windows::Win32::Foundation::{
    ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, E_FAIL, GENERIC_READ, GENERIC_WRITE, HANDLE,
    WAIT_OBJECT_0,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED,
    FILE_SHARE_NONE, OPEN_EXISTING, PIPE_ACCESS_DUPLEX, SECURITY_IDENTIFICATION,
    SECURITY_SQOS_PRESENT,
};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
    PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::Threading::{
    CreateEventW, ResetEvent, SetEvent, WaitForMultipleObjects, INFINITE,
};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

const WRITE_TIMEOUT: Duration = Duration::from_secs(3);
const BODY_TIMEOUT: Duration = Duration::from_secs(3);

pub struct Pipe {
    handle: Handle,
    reading: Handle,
    writing: Handle,
    /// 置位后，正在进行和之后的读写都立即失败
    closing: Handle,
}

fn event() -> Result<Handle> {
    unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.map(Handle)
}

fn millis(limit: Option<Duration>) -> u32 {
    limit.map_or(INFINITE, |d| d.as_millis() as u32)
}

impl Pipe {
    fn wrap(handle: HANDLE) -> Result<Self> {
        let handle = Handle(handle);
        Ok(Self {
            handle,
            reading: event()?,
            writing: event()?,
            closing: event()?,
        })
    }

    /// 只有一个实例：已经有人连着时，别的程序连不进来
    pub fn listen(name: &str, access: &Access) -> Result<Self> {
        let name = wide(name);
        let handle = unsafe {
            CreateNamedPipeW(
                PCWSTR(name.as_ptr()),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                256 * 1024,
                4 * 1024,
                0,
                Some(access.as_ptr()),
            )
        };
        if handle.is_invalid() {
            return Err(windows::core::Error::from_win32());
        }
        Self::wrap(handle)
    }

    pub fn connect(name: &str) -> Result<Self> {
        let name = wide(name);
        let handle = unsafe {
            CreateFileW(
                PCWSTR(name.as_ptr()),
                GENERIC_READ.0 | GENERIC_WRITE.0,
                FILE_SHARE_NONE,
                None,
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                None,
            )
        }?;
        Self::wrap(handle)
    }

    fn io(
        &self,
        event: &Handle,
        limit: Option<Duration>,
        start: impl FnOnce(*mut OVERLAPPED) -> Result<()>,
    ) -> Result<u32> {
        let mut op = OVERLAPPED {
            hEvent: event.raw(),
            ..Default::default()
        };
        let mut done = 0u32;
        unsafe {
            ResetEvent(event.raw())?;
            match start(&mut op) {
                Err(e) if win32(&e) != ERROR_IO_PENDING.0 => return Err(e),
                Err(_) => {
                    let both = [self.closing.raw(), event.raw()];
                    let woke = WaitForMultipleObjects(&both, false, millis(limit));
                    if woke.0 != WAIT_OBJECT_0.0 + 1 {
                        // op 在栈上，必须等取消真正完成才能返回
                        let _ = CancelIoEx(self.handle.raw(), Some(&op));
                        let _ = GetOverlappedResult(self.handle.raw(), &op, &mut done, true);
                        return Err(E_FAIL.into());
                    }
                }
                Ok(()) => {}
            }
            GetOverlappedResult(self.handle.raw(), &op, &mut done, true)?;
        }
        Ok(done)
    }

    pub fn accept(&self, limit: Option<Duration>) -> Result<()> {
        let accepted = self.io(&self.reading, limit, |op| unsafe {
            ConnectNamedPipe(self.handle.raw(), Some(op))
        });
        match accepted {
            Err(e) if win32(&e) != ERROR_PIPE_CONNECTED.0 => Err(e),
            _ => Ok(()),
        }
    }

    fn fill(&self, buf: &mut [u8], limit: Option<Duration>) -> Result<()> {
        let mut at = 0;
        while at < buf.len() {
            let n = self.io(&self.reading, limit, |op| unsafe {
                ReadFile(self.handle.raw(), Some(&mut buf[at..]), None, Some(op))
            })?;
            if n == 0 {
                return Err(E_FAIL.into());
            }
            at += n as usize;
        }
        Ok(())
    }

    /// 一条消息的内容；断开、超时、超长都返回 None
    pub fn read(&self, max: usize, limit: Option<Duration>) -> Option<Vec<u8>> {
        let mut head = [0u8; 4];
        self.fill(&mut head, limit).ok()?;
        let len = u32::from_le_bytes(head) as usize;
        if len == 0 || len > max {
            return None;
        }
        let mut body = vec![0u8; len];
        self.fill(&mut body, Some(BODY_TIMEOUT)).ok()?;
        Some(body)
    }

    /// 写不进去就当对方没了
    pub fn write(&self, data: &[u8]) {
        let mut at = 0;
        while at < data.len() {
            let sent = self.io(&self.writing, Some(WRITE_TIMEOUT), |op| unsafe {
                WriteFile(self.handle.raw(), Some(&data[at..]), None, Some(op))
            });
            match sent {
                Ok(n) if n > 0 => at += n as usize,
                _ => return self.close(),
            }
        }
    }

    pub fn close(&self) {
        let _ = unsafe { SetEvent(self.closing.raw()) };
    }

    /// 断开当前这位，准备接下一位
    pub fn recycle(&self) {
        unsafe {
            let _ = DisconnectNamedPipe(self.handle.raw());
            let _ = ResetEvent(self.closing.raw());
        }
    }

    pub fn client_pid(&self) -> Option<u32> {
        let mut pid = 0u32;
        unsafe { GetNamedPipeClientProcessId(self.handle.raw(), &mut pid) }.ok()?;
        Some(pid)
    }
}
