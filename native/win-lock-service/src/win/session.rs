//! 会话、锁屏状态和桌面。

use super::caller::image_of;
use super::{from_wide, Handle};
use crate::logic::core::Console;
use crate::logic::gate::{Desk, Seen};
use windows::core::PWSTR;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::RemoteDesktop::{
    ProcessIdToSessionId, WTSActive, WTSFreeMemory, WTSGetActiveConsoleSessionId,
    WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW, WTS_SESSIONSTATE_LOCK,
    WTS_SESSIONSTATE_UNLOCK,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetThreadDesktop, GetUserObjectInformationW, OpenInputDesktop, SetThreadDesktop,
    DESKTOP_ACCESS_FLAGS, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, HDESK, UOI_NAME,
};
use windows::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
use windows::Win32::System::Threading::{
    GetCurrentThreadId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

const GENERIC_ALL: u32 = 0x1000_0000;

pub fn of_process(pid: u32) -> Option<u32> {
    let mut id = 0u32;
    unsafe { ProcessIdToSessionId(pid, &mut id) }.ok()?;
    Some(id)
}

/// 查不出来一律算 Empty，也就是什么都不做
pub fn console() -> Console {
    let id = unsafe { WTSGetActiveConsoleSessionId() };
    if id == u32::MAX {
        return Console::Empty;
    }
    let mut buf = PWSTR::null();
    let mut bytes = 0u32;
    let asked =
        unsafe { WTSQuerySessionInformationW(None, id, WTSSessionInfoEx, &mut buf, &mut bytes) };
    if asked.is_err() || buf.is_null() {
        return Console::Empty;
    }
    let mut found = Console::Empty;
    unsafe {
        if bytes as usize >= size_of::<WTSINFOEXW>() {
            let info = &*(buf.0 as *const WTSINFOEXW);
            if info.Level == 1 {
                let level = info.Data.WTSInfoExLevel1;
                if level.SessionState == WTSActive && level.UserName[0] != 0 {
                    found = match level.SessionFlags as u32 {
                        WTS_SESSIONSTATE_LOCK => Console::Locked(id),
                        WTS_SESSIONSTATE_UNLOCK => Console::Unlocked(id),
                        _ => Console::Empty,
                    };
                }
            }
        }
        WTSFreeMemory(buf.0.cast());
    }
    found
}

fn desk_name(desk: HDESK) -> Option<Desk> {
    let mut buf = [0u16; 64];
    unsafe {
        GetUserObjectInformationW(
            HANDLE(desk.0),
            UOI_NAME,
            Some(buf.as_mut_ptr().cast()),
            size_of_val(&buf) as u32,
            None,
        )
    }
    .ok()?;
    Desk::from_name(&from_wide(&buf))
}

fn open_input(access: u32) -> Option<HDESK> {
    unsafe {
        OpenInputDesktop(
            DESKTOP_CONTROL_FLAGS(0),
            false,
            DESKTOP_ACCESS_FLAGS(access),
        )
    }
    .ok()
}

/// 系统自带的 LockApp。它的目录只有 TrustedInstaller 能写，别的程序冒充不了
fn cover_in_front() -> bool {
    let mut pid = 0u32;
    let mut windows = [0u16; 260];
    let image = unsafe {
        GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid));
        GetSystemWindowsDirectoryW(Some(&mut windows));
        if pid == 0 {
            return false;
        }
        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
            .ok()
            .and_then(|p| image_of(&Handle(p)))
    };
    let folder = format!("{}\\SystemApps\\Microsoft.LockApp_", from_wide(&windows)).to_lowercase();
    image.is_some_and(|image| {
        let image = image.to_lowercase();
        image.starts_with(&folder) && image.ends_with("\\lockapp.exe")
    })
}

/// 当前接收用户输入的桌面（Default 或 Winlogon）
pub fn input_desk() -> Option<Desk> {
    open_input(DESKTOP_READOBJECTS.0).and_then(|desk| {
        let name = desk_name(desk);
        let _ = unsafe { CloseDesktop(desk) };
        name
    })
}

/// 当前接收用户输入的桌面是不是普通的 Default 桌面（UAC 安全桌面或锁屏密码页会切到 Winlogon）
pub fn input_desk_is_default() -> bool {
    input_desk() == Some(Desk::Default)
}

/// 在 worker 的干活线程上调用
pub fn look(me: u32) -> Seen {
    let input = open_input(DESKTOP_READOBJECTS.0).and_then(|desk| {
        let name = desk_name(desk);
        let _ = unsafe { CloseDesktop(desk) };
        name
    });
    let bound = unsafe { GetThreadDesktop(GetCurrentThreadId()) }
        .ok()
        .and_then(desk_name);
    Seen {
        locked: console() == Console::Locked(me),
        input,
        bound,
        cover: cover_in_front(),
    }
}

/// 把当前线程绑到正在收键盘的桌面。线程有过窗口就绑不了，所以每次换桌面都换新线程。
pub fn bind_thread() -> bool {
    let Some(desk) = open_input(GENERIC_ALL) else {
        return false;
    };
    let bound = unsafe { SetThreadDesktop(desk) }.is_ok();
    if !bound {
        let _ = unsafe { CloseDesktop(desk) };
    }
    // 绑上后句柄留到进程结束：线程还在用它，而一次锁屏只会切换几次
    bound
}
