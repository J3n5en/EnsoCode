use crate::logic::keys::{events, CharOnLayout, Key, KeyEvent, Mods};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, GetKeyboardLayout, MapVirtualKeyExW, SendInput, VkKeyScanExW, INPUT, INPUT_0,
    INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, MAPVK_VK_TO_CHAR, MAPVK_VK_TO_VSC, VIRTUAL_KEY,
    VK_CAPITAL,
};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

/// 按锁屏界面当前的键盘布局把一个键拆成事件；先拆好，送之前才好再查一次锁屏
pub fn plan(key: Key) -> Vec<INPUT> {
    unsafe {
        let layout = GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), None));
        // 没有消息循环的线程看到的键盘状态停在它启动那一刻，所以每次用新线程问
        let caps_lock = std::thread::spawn(|| GetKeyState(VK_CAPITAL.0 as i32) & 1 != 0)
            .join()
            .unwrap_or(false);
        let on_layout = |c: char| {
            let unit = u16::try_from(c as u32).ok()?;
            let found = VkKeyScanExW(unit, layout) as u16;
            if found == u16::MAX {
                return None;
            }
            let vk = found & 0xff;
            // 最高位表示「死键」：按下去要等下一个字母拼重音，单独打不出来
            if MapVirtualKeyExW(vk as u32, MAPVK_VK_TO_CHAR, Some(layout)) >> 31 != 0 {
                return None;
            }
            Some(CharOnLayout {
                vk,
                mods: Mods::from_bits((found >> 8) as u8)?,
            })
        };
        let scan = |vk: u16| MapVirtualKeyExW(vk as u32, MAPVK_VK_TO_VSC, Some(layout)) as u16;
        events(key, caps_lock, on_layout, scan)
            .into_iter()
            .map(|KeyEvent { vk, scan, flags }| INPUT {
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
            })
            .collect()
    }
}

pub fn send(inputs: &[INPUT]) -> bool {
    unsafe { SendInput(inputs, size_of::<INPUT>() as i32) as usize == inputs.len() }
}
