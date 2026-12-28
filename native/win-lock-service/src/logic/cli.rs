//! 命令行。`setup-*` 由 EnsoCode 以普通权限启动，自己去弹 UAC；其余要管理员或由系统启动。

/// EnsoCode 按这些退出码给提示，改动要同步 `winLock/setup.ts`
pub const EXIT_FAILED: i32 = 1;
pub const EXIT_CANCELLED: i32 = 2;
pub const EXIT_TAMPERED: i32 = 3;
pub const EXIT_NOT_ADMIN: i32 = 4;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstallArgs {
    pub sha256: String,
    /// 允许连接的 EnsoCode.exe
    pub client: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Mode {
    SetupInstall(InstallArgs),
    SetupUninstall,
    Install { args: InstallArgs, user: String },
    Uninstall,
    Service,
    Worker { pipe: String },
    DesktopWorker { pipe: String },
    SecureDesktopWorker { pipe: String },
    Version,
}

impl InstallArgs {
    fn new(sha256: &str, client: &str) -> Option<Self> {
        let hash_ok = sha256.len() == 64 && sha256.bytes().all(|b| b.is_ascii_hexdigit());
        let drive = client.as_bytes();
        let path_ok = drive.len() > 3
            && drive[0].is_ascii_alphabetic()
            && &drive[1..3] == b":\\"
            && !client.contains(['"', '\0', '\r', '\n'])
            && !client.ends_with('\\');
        (hash_ok && path_ok).then(|| Self {
            sha256: sha256.to_ascii_lowercase(),
            client: client.to_string(),
        })
    }

    /// 交给提权进程的参数。路径里没有引号，也不会以反斜杠结尾，直接加引号就行
    pub fn elevated(&self, user: &str) -> String {
        format!("install {} {user} \"{}\"", self.sha256, self.client)
    }
}

/// 用户的 SID。它会拼进管道的权限描述里，所以只许这几种字符
pub fn is_sid(text: &str) -> bool {
    text.len() <= 184
        && text.strip_prefix("S-1-").is_some_and(|rest| {
            rest.split('-')
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        })
}

pub fn parse(args: &[String]) -> Option<Mode> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args[..] {
        ["setup-install", sha, client] => InstallArgs::new(sha, client).map(Mode::SetupInstall),
        ["setup-uninstall"] => Some(Mode::SetupUninstall),
        ["install", sha, user, client] if is_sid(user) => {
            InstallArgs::new(sha, client).map(|args| Mode::Install {
                args,
                user: user.into(),
            })
        }
        ["uninstall"] => Some(Mode::Uninstall),
        ["service"] => Some(Mode::Service),
        ["worker", pipe] => Some(Mode::Worker { pipe: pipe.into() }),
        ["desktop-worker", pipe] => Some(Mode::DesktopWorker { pipe: pipe.into() }),
        ["secure-desktop-worker", pipe] => Some(Mode::SecureDesktopWorker { pipe: pipe.into() }),
        ["version"] => Some(Mode::Version),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HASH: &str = "ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

    const SID: &str = "S-1-5-21-1004336348-1177238915-682003330-1001";

    fn args(list: &[&str]) -> Option<Mode> {
        parse(&list.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn install_needs_a_full_hash_and_a_local_absolute_path() {
        let client = r"C:\Users\Jason Li\AppData\Local\Programs\enso-code\EnsoCode.exe";
        let Some(Mode::SetupInstall(parsed)) = args(&["setup-install", HASH, client]) else {
            panic!("valid arguments were refused");
        };
        assert_eq!(parsed.sha256, HASH.to_lowercase());
        assert_eq!(
            parsed.elevated(SID),
            format!("install {} {SID} \"{client}\"", HASH.to_lowercase())
        );
        for (hash, path) in [
            ("", client),
            (&HASH[1..], client),
            (HASH, ""),
            (HASH, r"\\server\share\EnsoCode.exe"),
            (HASH, "EnsoCode.exe"),
            (HASH, r"C:\EnsoCode\"),
            (HASH, "C:\\a\" uninstall \"b.exe"),
        ] {
            assert_eq!(args(&["install", hash, SID, path]), None, "{hash} {path}");
        }
        assert!(args(&["install", HASH, SID, client]).is_some());
        for user in [
            "",
            "S-1-",
            "S-1-5-",
            "WD",
            "S-1-5-32)(A;;GA;;;WD",
            "S-1-5-21 -1",
        ] {
            assert_eq!(args(&["install", HASH, user, client]), None, "{user}");
        }
    }

    #[test]
    fn unknown_or_incomplete_commands_do_nothing() {
        for bad in [
            &[][..],
            &["install"],
            &["uninstall", "now"],
            &["worker"],
            &["--help"],
        ] {
            assert_eq!(args(bad), None);
        }
        assert_eq!(args(&["uninstall"]), Some(Mode::Uninstall));
    }
}
