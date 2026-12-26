//! 连上来的是不是安装时登记的那个 EnsoCode。
//! 同一个用户下的恶意程序能启动或注入正版 EnsoCode，所以这不是安全边界，
//! 对方的进程号本身也有办法伪造。这里只挡住别的用户、别的会话、沙盒程序和随手写的脚本；真正的边界是服务只会做的那几件事。

use super::{from_wide, pwstr, session, setup, Handle};
use crate::logic::core::Console;
use crate::logic::protocol::HelloStatus;
use std::path::Path;
use windows::core::PWSTR;
use windows::Win32::Foundation::{LocalFree, HANDLE, HLOCAL};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TokenUser, PSID, TOKEN_INFORMATION_CLASS, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
};
use windows::Win32::System::RemoteDesktop::WTSQueryUserToken;
use windows::Win32::System::SystemServices::SECURITY_MANDATORY_MEDIUM_RID;
use windows::Win32::System::Threading::{
    OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};

/// u64 保证对齐，够放下结构体
struct TokenInfo(Vec<u64>);

impl TokenInfo {
    fn read(token: &Handle, class: TOKEN_INFORMATION_CLASS) -> Option<Self> {
        let mut buf = vec![0u64; 32];
        let mut len = 0u32;
        unsafe {
            GetTokenInformation(
                token.raw(),
                class,
                Some(buf.as_mut_ptr().cast()),
                (buf.len() * 8) as u32,
                &mut len,
            )
        }
        .ok()?;
        Some(Self(buf))
    }

    fn user(&self) -> PSID {
        unsafe { (*(self.0.as_ptr() as *const TOKEN_USER)).User.Sid }
    }

    fn integrity(&self) -> u32 {
        unsafe {
            let sid = (*(self.0.as_ptr() as *const TOKEN_MANDATORY_LABEL))
                .Label
                .Sid;
            let last = *GetSidSubAuthorityCount(sid) as u32;
            *GetSidSubAuthority(sid, last.saturating_sub(1))
        }
    }
}

pub fn image_of(process: &Handle) -> Option<String> {
    let mut buf = vec![0u16; 32_768];
    let mut len = buf.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(process.raw(), PROCESS_NAME_WIN32, pwstr(&mut buf), &mut len)
    }
    .ok()?;
    Some(from_wide(&buf[..len as usize]))
}

/// 令牌属于谁，写成 S-1-… 的样子
pub fn user_of(token: &Handle) -> Option<String> {
    let info = TokenInfo::read(token, TokenUser)?;
    let mut text = PWSTR::null();
    unsafe {
        ConvertSidToStringSidW(info.user(), &mut text).ok()?;
        let sid = text.to_string().ok();
        LocalFree(Some(HLOCAL(text.0.cast())));
        sid
    }
}

/// 安装时把 EnsoCode 的路径换成系统报告进程时用的那种写法：短文件名、联接都展开
pub fn canonical(path: &str) -> Option<String> {
    let full = std::fs::canonicalize(Path::new(path)).ok()?;
    let full = full.to_str()?.strip_prefix(r"\\?\")?;
    (full.as_bytes().get(1..3) == Some(b":\\")).then(|| full.to_lowercase())
}

/// 通过时返回对方的会话号
pub fn verify(pid: u32) -> Result<u32, HelloStatus> {
    let session = session::of_process(pid).ok_or(HelloStatus::Refused)?;
    match session::console() {
        Console::Locked(id) | Console::Unlocked(id) if id == session => {}
        _ => return Err(HelloStatus::Away),
    }
    is_registered(pid, session)
        .map(|()| session)
        .ok_or(HelloStatus::Refused)
}

fn is_registered(pid: u32, session: u32) -> Option<()> {
    unsafe {
        let process = Handle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
        // 系统给的已经是解析过联接的真实路径，直接比字符串。
        // 不去打开它：那等于让 SYSTEM 去碰对方摆好的路径
        if image_of(&process)?.to_lowercase() != setup::registered_client()? {
            return None;
        }
        let mut token = HANDLE::default();
        OpenProcessToken(process.raw(), TOKEN_QUERY, &mut token).ok()?;
        let token = Handle(token);
        if TokenInfo::read(&token, TokenIntegrityLevel)?.integrity()
            < SECURITY_MANDATORY_MEDIUM_RID as u32
        {
            return None;
        }
        let mut owner = HANDLE::default();
        WTSQueryUserToken(session, &mut owner).ok()?;
        let owner = Handle(owner);
        let registered = setup::registered_user()?;
        if user_of(&token)? != registered || user_of(&owner)? != registered {
            return None;
        }
    }
    Some(())
}
