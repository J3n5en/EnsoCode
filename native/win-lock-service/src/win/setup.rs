//! 安装与卸载。唯一会提权的地方：从用户可写目录里启动，只往 Program Files 里写自己。

use super::service::SERVICE_NAME;
use super::{caller, log, pwstr, wide, win32, Access, Handle};
use crate::logic::cli::{
    is_sid, InstallArgs, EXIT_CANCELLED, EXIT_FAILED, EXIT_NOT_ADMIN, EXIT_TAMPERED,
};
use crate::logic::limiter::Saved;
use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use windows::core::{Result, PCWSTR};
use windows::Win32::Foundation::{
    ERROR_CANCELLED, ERROR_FILE_NOT_FOUND, ERROR_SERVICE_DOES_NOT_EXIST,
    ERROR_SERVICE_MARKED_FOR_DELETE, ERROR_SERVICE_NOT_ACTIVE, E_FAIL, HANDLE,
};
use windows::Win32::Security::Cryptography::{BCryptHash, BCRYPT_SHA256_ALG_HANDLE};
use windows::Win32::Security::{
    CreateWellKnownSid, GetTokenInformation, SetTokenInformation, TokenElevation, TokenOwner,
    WinBuiltinAdministratorsSid, DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSID, TOKEN_ADJUST_DEFAULT, TOKEN_ELEVATION, TOKEN_OWNER,
    TOKEN_QUERY,
};
use windows::Win32::Storage::FileSystem::{
    CreateDirectoryW, MoveFileExW, FILE_SHARE_READ, MOVEFILE_DELAY_UNTIL_REBOOT,
};
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegGetValueW, RegSetKeySecurity, RegSetKeyValueW,
    HKEY, HKEY_LOCAL_MACHINE, KEY_ALL_ACCESS, REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_SZ,
};
use windows::Win32::System::Services::{
    ChangeServiceConfig2W, CloseServiceHandle, ControlService, CreateServiceW, DeleteService,
    OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, StartServiceW, SC_ACTION,
    SC_ACTION_RESTART, SC_HANDLE, SC_MANAGER_CONNECT, SC_MANAGER_CREATE_SERVICE,
    SC_STATUS_PROCESS_INFO, SERVICE_ALL_ACCESS, SERVICE_AUTO_START, SERVICE_CONFIG_DESCRIPTION,
    SERVICE_CONFIG_FAILURE_ACTIONS, SERVICE_CONTROL_STOP, SERVICE_DESCRIPTIONW,
    SERVICE_ERROR_NORMAL, SERVICE_FAILURE_ACTIONSW, SERVICE_QUERY_STATUS, SERVICE_RUNNING,
    SERVICE_STATUS, SERVICE_STATUS_PROCESS, SERVICE_STOP, SERVICE_STOPPED,
    SERVICE_WIN32_OWN_PROCESS,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetExitCodeProcess, OpenProcess, OpenProcessToken, WaitForSingleObject,
    INFINITE, PROCESS_SYNCHRONIZE,
};
use windows::Win32::UI::Shell::{
    FOLDERID_ProgramFiles, SHGetKnownFolderPath, ShellExecuteExW, KF_FLAG_DEFAULT,
    SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
};
use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

const DELETE: u32 = 0x0001_0000;
const REGISTRY_KEY: &str = r"SOFTWARE\EnsoCodeLockScreen";
const CLIENT_VALUE: &str = "Client";
const USER_VALUE: &str = "User";
const ATTEMPTS_VALUE: &str = "Attempts";
/// SYSTEM 和管理员可写，其他人只读；不继承上级
const DIR_ACCESS: &str = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)";
/// 注册表键同样写死权限：继承来的那份会给创建者本人完全控制，他的普通程序就能改次数和登记的用户
const KEY_ACCESS: &str = "O:BAD:P(A;CI;KA;;;SY)(A;CI;KA;;;BA)(A;CI;KR;;;BU)";
const WAIT: Duration = Duration::from_secs(15);

pub fn install_dir() -> Result<PathBuf> {
    // 不读 %ProgramFiles%：环境变量能被普通用户改
    let path = unsafe { SHGetKnownFolderPath(&FOLDERID_ProgramFiles, KF_FLAG_DEFAULT, None) }?;
    let text = unsafe { path.to_string() };
    unsafe { CoTaskMemFree(Some(path.0.cast())) };
    Ok(PathBuf::from(text.map_err(|_| E_FAIL)?).join("EnsoCode Lock Screen"))
}

pub fn install_exe() -> Result<PathBuf> {
    Ok(install_dir()?.join("enso-lock-screen.exe"))
}

// ---- 普通权限：弹 UAC ----

pub fn ask_install(args: &InstallArgs) -> i32 {
    // 从核对到安装结束一直占着这个文件：别的程序改不了、删不了、也换不了它
    let Ok((_held, bytes)) = read_self() else {
        return EXIT_FAILED;
    };
    if sha256(&bytes) != args.sha256 {
        return EXIT_TAMPERED;
    }
    // 在这里取而不在提权后取：标准用户提权时填的是管理员的账户
    let Some(user) = my_token().and_then(|t| caller::user_of(&t)) else {
        return EXIT_FAILED;
    };
    elevate(&args.elevated(&user))
}

pub fn ask_uninstall() -> i32 {
    let Ok((_held, _)) = read_self() else {
        return EXIT_FAILED;
    };
    elevate("uninstall")
}

fn read_self() -> std::io::Result<(File, Vec<u8>)> {
    let mut file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ.0)
        .open(std::env::current_exe()?)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok((file, bytes))
}

fn elevate(parameters: &str) -> i32 {
    let Ok(exe) = std::env::current_exe() else {
        return EXIT_FAILED;
    };
    let (verb, file, parameters) = (wide("runas"), wide(&exe), wide(parameters));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: PCWSTR(verb.as_ptr()),
        lpFile: PCWSTR(file.as_ptr()),
        lpParameters: PCWSTR(parameters.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        if let Err(e) = ShellExecuteExW(&mut info) {
            return if win32(&e) == ERROR_CANCELLED.0 {
                EXIT_CANCELLED
            } else {
                EXIT_FAILED
            };
        }
        let process = Handle(info.hProcess);
        WaitForSingleObject(process.raw(), INFINITE);
        let mut code = EXIT_FAILED as u32;
        let _ = GetExitCodeProcess(process.raw(), &mut code);
        code as i32
    }
}

fn sha256(bytes: &[u8]) -> String {
    let mut hash = [0u8; 32];
    let _ = unsafe { BCryptHash(BCRYPT_SHA256_ALG_HANDLE, None, bytes, &mut hash) };
    hash.iter().map(|b| format!("{b:02x}")).collect()
}

fn my_token() -> Option<Handle> {
    let mut token = HANDLE::default();
    unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }.ok()?;
    Some(Handle(token))
}

fn elevated() -> bool {
    let Some(token) = my_token() else {
        return false;
    };
    unsafe {
        let mut info = TOKEN_ELEVATION::default();
        let mut len = 0u32;
        GetTokenInformation(
            token.raw(),
            TokenElevation,
            Some((&raw mut info).cast()),
            size_of_val(&info) as u32,
            &mut len,
        )
        .is_ok()
            && info.TokenIsElevated != 0
    }
}

// ---- 管理员权限 ----

pub fn install(args: &InstallArgs, user: &str) -> i32 {
    if !elevated() {
        return EXIT_NOT_ADMIN;
    }
    // 写进 Program Files 的是核对过的这份内存，不会再去读一次磁盘
    let Ok((_held, bytes)) = read_self() else {
        return EXIT_FAILED;
    };
    if sha256(&bytes) != args.sha256 {
        return EXIT_TAMPERED;
    }
    let Some(client) = caller::canonical(&args.client) else {
        return EXIT_FAILED;
    };
    match put_in_place(&bytes, &client, user) {
        Ok(()) => 0,
        Err(e) => {
            log(&format!("install failed: {:#x}", e.code().0));
            eprintln!("install failed: {e}");
            let _ = remove_all();
            EXIT_FAILED
        }
    }
}

pub fn uninstall() -> i32 {
    if !elevated() {
        return EXIT_NOT_ADMIN;
    }
    match remove_all() {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("uninstall failed: {e}");
            EXIT_FAILED
        }
    }
}

/// 属主有权改权限，所以装的东西一律归管理员组，不归点「是」的那个人
fn own_as_administrators() -> Result<()> {
    let mut sid = [0u64; 9];
    let mut len = size_of_val(&sid) as u32;
    let sid = PSID(sid.as_mut_ptr().cast());
    let mut token = HANDLE::default();
    unsafe {
        CreateWellKnownSid(WinBuiltinAdministratorsSid, None, Some(sid), &mut len)?;
        OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_DEFAULT, &mut token)?;
        let token = Handle(token);
        let owner = TOKEN_OWNER { Owner: sid };
        SetTokenInformation(
            token.raw(),
            TokenOwner,
            (&raw const owner).cast(),
            size_of_val(&owner) as u32,
        )
    }
}

fn protect_key() -> Result<()> {
    let access = Access::new(KEY_ACCESS)?;
    let name = wide(REGISTRY_KEY);
    let mut key = HKEY::default();
    unsafe {
        RegCreateKeyExW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(name.as_ptr()),
            None,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_ALL_ACCESS,
            Some(access.as_ptr()),
            &mut key,
            None,
        )
        .ok()?;
        // 键早就在的话，上面不会改它的权限
        let set = RegSetKeySecurity(
            key,
            OWNER_SECURITY_INFORMATION
                | DACL_SECURITY_INFORMATION
                | PROTECTED_DACL_SECURITY_INFORMATION,
            access.descriptor(),
        );
        let _ = RegCloseKey(key);
        set.ok()
    }
}

fn put_in_place(bytes: &[u8], client: &str, user: &str) -> Result<()> {
    own_as_administrators()?;
    remove_service()?;
    let dir = install_dir()?;
    remove_dir(&dir)?;
    // 建目录时就带上权限，没有先建后改的空档；已存在会直接报错
    let access = Access::new(DIR_ACCESS)?;
    let name = wide(&dir);
    unsafe { CreateDirectoryW(PCWSTR(name.as_ptr()), Some(access.as_ptr())) }?;
    let exe = install_exe()?;
    let mut file = File::create_new(&exe)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    if std::fs::read(&exe)? != bytes {
        return Err(E_FAIL.into());
    }
    protect_key()?;
    write_value(CLIENT_VALUE, client)?;
    write_value(USER_VALUE, user)?;
    create_service(&exe)
}

fn remove_all() -> Result<()> {
    remove_service()?;
    remove_dir(&install_dir()?)?;
    let key = wide(REGISTRY_KEY);
    let gone = unsafe { RegDeleteTreeW(HKEY_LOCAL_MACHINE, PCWSTR(key.as_ptr())) };
    if gone.is_err() && gone != ERROR_FILE_NOT_FOUND {
        return Err(gone.into());
    }
    Ok(())
}

/// 服务报告已停止之后，进程可能还占着 exe 一小会儿
fn remove_dir(dir: &Path) -> Result<()> {
    let give_up = Instant::now() + WAIT;
    loop {
        // 目录里的链接只删链接本身，不会跟过去
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) if Instant::now() >= give_up => {
                // 从安装目录里直接运行 uninstall 时删不掉自己，重启时再删
                let exe = wide(dir.join("enso-lock-screen.exe"));
                let dir = wide(dir);
                for path in [&exe, &dir] {
                    let _ = unsafe {
                        MoveFileExW(
                            PCWSTR(path.as_ptr()),
                            PCWSTR::null(),
                            MOVEFILE_DELAY_UNTIL_REBOOT,
                        )
                    };
                }
                return Err(e.into());
            }
            Err(_) => std::thread::sleep(Duration::from_millis(200)),
        }
    }
}

// ---- 服务 ----

struct Sc(SC_HANDLE);

impl Drop for Sc {
    fn drop(&mut self) {
        let _ = unsafe { CloseServiceHandle(self.0) };
    }
}

fn manager(access: u32) -> Result<Sc> {
    unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), access) }.map(Sc)
}

fn status(service: &Sc) -> Result<SERVICE_STATUS_PROCESS> {
    let mut buf = [0u8; size_of::<SERVICE_STATUS_PROCESS>()];
    let mut needed = 0u32;
    unsafe {
        QueryServiceStatusEx(
            service.0,
            SC_STATUS_PROCESS_INFO,
            Some(&mut buf),
            &mut needed,
        )?;
        Ok(std::ptr::read_unaligned(buf.as_ptr().cast()))
    }
}

fn remove_service() -> Result<()> {
    let manager = manager(SC_MANAGER_CONNECT)?;
    let name = wide(SERVICE_NAME);
    let service = match unsafe {
        OpenServiceW(
            manager.0,
            PCWSTR(name.as_ptr()),
            SERVICE_STOP | SERVICE_QUERY_STATUS | DELETE,
        )
    } {
        Ok(service) => Sc(service),
        Err(e) if win32(&e) == ERROR_SERVICE_DOES_NOT_EXIST.0 => return Ok(()),
        Err(e) => return Err(e),
    };
    let pid = status(&service)?.dwProcessId;
    let process = (pid != 0)
        .then(|| unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }.ok())
        .flatten()
        .map(Handle);
    let mut ignored = SERVICE_STATUS::default();
    match unsafe { ControlService(service.0, SERVICE_CONTROL_STOP, &mut ignored) } {
        Err(e) if win32(&e) != ERROR_SERVICE_NOT_ACTIVE.0 => return Err(e),
        _ => {}
    }
    let give_up = Instant::now() + WAIT;
    while status(&service)?.dwCurrentState != SERVICE_STOPPED {
        if Instant::now() >= give_up {
            return Err(E_FAIL.into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if let Some(process) = process {
        unsafe { WaitForSingleObject(process.raw(), WAIT.as_millis() as u32) };
    }
    match unsafe { DeleteService(service.0) } {
        Err(e) if win32(&e) != ERROR_SERVICE_MARKED_FOR_DELETE.0 => Err(e),
        _ => Ok(()),
    }
}

fn create_service(exe: &Path) -> Result<()> {
    let manager = manager(SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE)?;
    let name = wide(SERVICE_NAME);
    let title = wide("EnsoCode Lock Screen");
    let command = wide(format!("\"{}\" service", exe.display()));
    let give_up = Instant::now() + WAIT;
    let service = loop {
        // 不填账户就是 LocalSystem
        let created = unsafe {
            CreateServiceW(
                manager.0,
                PCWSTR(name.as_ptr()),
                PCWSTR(title.as_ptr()),
                SERVICE_ALL_ACCESS,
                SERVICE_WIN32_OWN_PROCESS,
                SERVICE_AUTO_START,
                SERVICE_ERROR_NORMAL,
                PCWSTR(command.as_ptr()),
                PCWSTR::null(),
                None,
                PCWSTR::null(),
                PCWSTR::null(),
                PCWSTR::null(),
            )
        };
        match created {
            Ok(service) => break Sc(service),
            // 有人开着「服务」窗口时，旧的要等它关掉句柄才真正消失
            Err(e)
                if win32(&e) == ERROR_SERVICE_MARKED_FOR_DELETE.0 && Instant::now() < give_up =>
            {
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(e) => return Err(e),
        }
    };
    let mut text = wide(
        "Shows the Windows lock screen on a phone paired with EnsoCode and forwards its key presses. \
         Works only while this computer is locked. Turn it off in EnsoCode settings to remove it.",
    );
    let description = SERVICE_DESCRIPTIONW {
        lpDescription: pwstr(&mut text),
    };
    let mut restart = [SC_ACTION {
        Type: SC_ACTION_RESTART,
        Delay: 5_000,
    }; 3];
    let failure = SERVICE_FAILURE_ACTIONSW {
        dwResetPeriod: 24 * 60 * 60,
        cActions: restart.len() as u32,
        lpsaActions: restart.as_mut_ptr(),
        ..Default::default()
    };
    unsafe {
        ChangeServiceConfig2W(
            service.0,
            SERVICE_CONFIG_DESCRIPTION,
            Some((&raw const description).cast::<c_void>()),
        )?;
        ChangeServiceConfig2W(
            service.0,
            SERVICE_CONFIG_FAILURE_ACTIONS,
            Some((&raw const failure).cast::<c_void>()),
        )?;
        StartServiceW(service.0, None)?;
    }
    let give_up = Instant::now() + WAIT;
    loop {
        match status(&service)?.dwCurrentState {
            SERVICE_RUNNING => return Ok(()),
            SERVICE_STOPPED => return Err(E_FAIL.into()),
            _ if Instant::now() >= give_up => return Err(E_FAIL.into()),
            _ => std::thread::sleep(Duration::from_millis(100)),
        }
    }
}

// ---- 注册表：HKLM 下只有管理员能写 ----

fn write_value(name: &str, value: &str) -> Result<()> {
    let (key, name, value) = (wide(REGISTRY_KEY), wide(name), wide(value));
    unsafe {
        RegSetKeyValueW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(key.as_ptr()),
            PCWSTR(name.as_ptr()),
            REG_SZ.0,
            Some(value.as_ptr().cast()),
            (value.len() * 2) as u32,
        )
    }
    .ok()
}

fn read_value(name: &str) -> Option<String> {
    let (key, name) = (wide(REGISTRY_KEY), wide(name));
    let mut buf = vec![0u16; 32_768];
    let mut bytes = (buf.len() * 2) as u32;
    unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(key.as_ptr()),
            PCWSTR(name.as_ptr()),
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr().cast()),
            Some(&mut bytes),
        )
    }
    .ok()
    .ok()?;
    Some(super::from_wide(&buf))
}

pub fn registered_client() -> Option<String> {
    read_value(CLIENT_VALUE)
}

pub fn registered_user() -> Option<String> {
    read_value(USER_VALUE).filter(|sid| is_sid(sid))
}

pub fn load_attempts() -> Saved {
    read_value(ATTEMPTS_VALUE)
        .and_then(|text| Saved::from_text(&text))
        .unwrap_or_default()
}

pub fn save_attempts(saved: Saved) -> bool {
    match write_value(ATTEMPTS_VALUE, &saved.to_text()) {
        Ok(()) => true,
        Err(e) => {
            log(&format!("cannot save the attempt count: {:#x}", e.code().0));
            false
        }
    }
}
