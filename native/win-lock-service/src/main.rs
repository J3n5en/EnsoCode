//! EnsoCode 的 Windows 锁屏组件：锁屏时把画面交给 EnsoCode，把手机上按的键送进锁屏。
//! 设计、威胁模型和真机步骤见 README.md。

mod logic;
#[cfg(windows)]
mod win;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(mode) = logic::cli::parse(&args) else {
        std::process::exit(logic::cli::EXIT_FAILED);
    };
    #[cfg(windows)]
    std::process::exit(win::run(mode));
    #[cfg(not(windows))]
    {
        let _ = mode;
        std::process::exit(logic::cli::EXIT_FAILED);
    }
}
