mod caller;
mod capture;
mod desktop_worker;
mod input;
mod pipe;
mod secure_desktop_worker;
mod service;
mod session;
mod setup;
mod spawn;
mod worker;

use crate::logic::cli::{Mode, EXIT_FAILED};
use crate::logic::protocol::PROTOCOL;
use std::ffi::OsStr;
use std::io::Write;
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL};
use windows::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::System::LibraryLoader::{
    SetDefaultDllDirectories, LOAD_LIBRARY_SEARCH_SYSTEM32,
};

pub fn run(mode: Mode) -> i32 {
    // 静态导入的 DLL 由链接参数 /DEPENDENTLOADFLAG 管，这里管运行中再加载的
    if unsafe { SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) }.is_err() {
        return EXIT_FAILED;
    }
    match mode {
        Mode::SetupInstall(args) => setup::ask_install(&args),
        Mode::SetupUninstall => setup::ask_uninstall(),
        Mode::Install { args, user } => setup::install(&args, &user),
        Mode::Uninstall => setup::uninstall(),
        Mode::Service => service::dispatch(),
        Mode::Worker { pipe } => worker::main(&pipe),
        Mode::DesktopWorker { pipe } => desktop_worker::main(&pipe),
        Mode::SecureDesktopWorker { pipe } => secure_desktop_worker::main(&pipe),
        Mode::Version => {
            println!("{} protocol {PROTOCOL}", env!("CARGO_PKG_VERSION"));
            0
        }
    }
}

pub struct Handle(HANDLE);

// 内核句柄可以跨线程用
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}

impl Handle {
    pub fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _ = unsafe { CloseHandle(self.0) };
        }
    }
}

pub fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain([0]).collect()
}

pub fn from_wide(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

pub fn pwstr(buf: &mut [u16]) -> PWSTR {
    PWSTR(buf.as_mut_ptr())
}

pub fn win32(e: &windows::core::Error) -> u32 {
    e.code().0 as u32 & 0xffff
}

/// 一段 SDDL 对应的安全属性，用于创建管道和目录
pub struct Access {
    attributes: SECURITY_ATTRIBUTES,
}

impl Access {
    pub fn new(sddl: &str) -> windows::core::Result<Self> {
        let text = wide(sddl);
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                windows::core::PCWSTR(text.as_ptr()),
                SDDL_REVISION_1,
                &mut descriptor,
                None,
            )?;
        }
        Ok(Self {
            attributes: SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor.0,
                bInheritHandle: false.into(),
            },
        })
    }

    pub fn descriptor(&self) -> PSECURITY_DESCRIPTOR {
        PSECURITY_DESCRIPTOR(self.attributes.lpSecurityDescriptor)
    }

    pub fn as_ptr(&self) -> *const SECURITY_ATTRIBUTES {
        &self.attributes
    }
}

impl Drop for Access {
    fn drop(&mut self) {
        unsafe { LocalFree(Some(HLOCAL(self.attributes.lpSecurityDescriptor))) };
    }
}

/// 只记桌面切换、截图方式和错误。按键的内容、个数和时间都不记：同机用户能读这个文件。
pub fn log(line: &str) {
    const MAX: u64 = 256 * 1024;
    let Ok(dir) = setup::install_dir() else {
        return;
    };
    let path: PathBuf = dir.join("service.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > MAX) {
        let _ = std::fs::remove_file(&path);
    }
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    else {
        return;
    };
    let ms = service::unix_ms();
    let _ = writeln!(file, "{ms} [{}] {line}", std::process::id());
}
