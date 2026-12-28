//! 解锁桌面（winsta0\Default）高权限鼠键注入进程：
//! - 仅绑定用户 Default 桌面，绝不触碰 Winlogon / UAC 安全桌面；
//! - 每次 SendInput 前二次确认当前未锁屏、输入桌面为 Default、且前台与落点窗口不在安全/密码管理器黑名单内；
//! - 由服务按需拉起，锁屏、断连或空闲 30 秒后由 Job Object 自动销毁。

use super::caller::image_of;
use super::pipe::Pipe;
use super::{session, wide, Handle};
use crate::logic::cli::EXIT_FAILED;
use crate::logic::core::Console;
use crate::logic::protocol::{Command, Event, MAX_COMMAND};
use std::path::Path;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, OpenDesktopW, SetThreadDesktop, DESKTOP_CONTROL_FLAGS,
};
use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT, MOUSE_EVENT_FLAGS,
    VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId, WindowFromPoint,
    GA_ROOT, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

const GENERIC_ALL: u32 = 0x1000_0000;

/// 即使在 SYSTEM 进程里也必须拦截的凭据存储、安全凭据框与主流密码管理器可执行名（小写不含 .exe）
const SENSITIVE_EXES: &[&str] = &[
    "credentialuibroker",
    "sechealthui",
    "logonui",
    "winlogon",
    "lsass",
    "credwiz",
    "vaultcmd",
    "bitwarden",
    "dashlane",
    "lastpass",
    "enpass",
    "protonpass",
];

const SENSITIVE_EXE_PREFIXES: &[&str] = &["1password", "keepass"];

fn is_sensitive_exe(exe_stem_lower: &str) -> bool {
    SENSITIVE_EXES.contains(&exe_stem_lower)
        || SENSITIVE_EXE_PREFIXES
            .iter()
            .any(|prefix| exe_stem_lower.starts_with(prefix))
}

fn hwnd_is_sensitive(hwnd: HWND) -> bool {
    if hwnd.0.is_null() {
        return false;
    }
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let targets = if !root.0.is_null() && root != hwnd {
        [hwnd, root]
    } else {
        [hwnd, HWND::default()]
    };
    for h in targets {
        if h.0.is_null() {
            continue;
        }
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(h, Some(&mut pid));
        }
        if pid == 0 {
            continue;
        }
        let image = unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
                .ok()
                .and_then(|p| image_of(&Handle(p)))
        };
        let sensitive = image
            .as_deref()
            .and_then(|path| Path::new(path).file_stem()?.to_str())
            .is_some_and(|stem| is_sensitive_exe(&stem.to_ascii_lowercase()));
        if sensitive {
            return true;
        }
    }
    false
}

fn target_allowed(my_session: u32, point: Option<(i32, i32)>) -> bool {
    if session::console() != Console::Unlocked(my_session) {
        return false;
    }
    if !session::input_desk_is_default() {
        return false;
    }
    let fg = unsafe { GetForegroundWindow() };
    if hwnd_is_sensitive(fg) {
        return false;
    }
    if let Some((x, y)) = point {
        let under = unsafe { WindowFromPoint(POINT { x, y }) };
        if hwnd_is_sensitive(under) {
            return false;
        }
    }
    true
}

fn bind_default_desktop() -> bool {
    let name = wide("Default");
    let Ok(desk) = (unsafe {
        OpenDesktopW(
            PCWSTR(name.as_ptr()),
            DESKTOP_CONTROL_FLAGS(0),
            false,
            GENERIC_ALL,
        )
    }) else {
        return false;
    };
    let ok = unsafe { SetThreadDesktop(desk) }.is_ok();
    if !ok {
        let _ = unsafe { CloseDesktop(desk) };
    }
    ok
}

pub(crate) fn send_mouse(x: i32, y: i32, flags: u32, data: i32) -> bool {
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
        let width = (vw - 1).max(1) as f64;
        let height = (vh - 1).max(1) as f64;
        let dx = (((x - vx) as f64) * 65535.0 / width).round() as i32;
        let dy = (((y - vy) as f64) * 65535.0 / height).round() as i32;
        let combined = MOUSEEVENTF_MOVE
            | MOUSEEVENTF_ABSOLUTE
            | MOUSEEVENTF_VIRTUALDESK
            | MOUSE_EVENT_FLAGS(flags);
        let input = [INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    mouseData: data as u32,
                    dwFlags: combined,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }];
        SendInput(&input, size_of::<INPUT>() as i32) == 1
    }
}

pub(crate) fn send_key(vk: u16, scan: u16, flags: u32) -> bool {
    unsafe {
        let input = [INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: scan,
                    dwFlags: KEYBD_EVENT_FLAGS(flags),
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }];
        SendInput(&input, size_of::<INPUT>() as i32) == 1
    }
}

pub fn main(pipe_name: &str) -> i32 {
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let (Ok(pipe), Some(my_session)) = (
        Pipe::connect(pipe_name),
        session::of_process(std::process::id()),
    ) else {
        return EXIT_FAILED;
    };
    if !bind_default_desktop() {
        return EXIT_FAILED;
    }
    while let Some(cmd) = pipe
        .read(MAX_COMMAND, None)
        .and_then(|body| Command::decode(&body))
    {
        match cmd {
            Command::DesktopMouse {
                id,
                x,
                y,
                flags,
                data,
            } => {
                let sent =
                    target_allowed(my_session, Some((x, y))) && send_mouse(x, y, flags, data);
                pipe.write(&Event::DesktopInputDone { id, sent }.encode());
            }
            Command::DesktopKey {
                id,
                vk,
                scan,
                flags,
            } => {
                let sent = target_allowed(my_session, None) && send_key(vk, scan, flags);
                pipe.write(&Event::DesktopInputDone { id, sent }.encode());
            }
            _ => break,
        }
    }
    0
}
