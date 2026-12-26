import koffi from 'koffi';

const kernel32 = koffi.load('kernel32.dll');
const user32 = koffi.load('user32.dll');

const PROCESSENTRY32W = koffi.struct('PROCESSENTRY32W', {
  dwSize: 'uint32',
  cntUsage: 'uint32',
  th32ProcessID: 'uint32',
  th32DefaultHeapID: 'uintptr_t',
  th32ModuleID: 'uint32',
  cntThreads: 'uint32',
  th32ParentProcessID: 'uint32',
  pcPriClassBase: 'int32',
  dwFlags: 'uint32',
  szExeFile: koffi.array('char16_t', 260),
});
koffi.struct('RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });

const CreateToolhelp32Snapshot = kernel32.func(
  'intptr_t __stdcall CreateToolhelp32Snapshot(uint32 flags, uint32 pid)'
);
const Process32FirstW = kernel32.func(
  'bool __stdcall Process32FirstW(intptr_t snapshot, _Inout_ PROCESSENTRY32W *entry)'
);
const Process32NextW = kernel32.func(
  'bool __stdcall Process32NextW(intptr_t snapshot, _Inout_ PROCESSENTRY32W *entry)'
);
const CloseHandle = kernel32.func('bool __stdcall CloseHandle(intptr_t handle)');
const CreateFileW = kernel32.func(
  'intptr_t __stdcall CreateFileW(str16 name, uint32 access, uint32 share, intptr_t security, uint32 creation, uint32 flags, intptr_t templateFile)'
);

/** GENERIC_READ + 不共享 + OPEN_EXISTING。句柄随测试进程退出关闭，无需子进程或管道。 */
export function lockFile(file) {
  const handle = CreateFileW(file, 0x80000000, 0, 0, 3, 0, 0);
  if (Number(handle) === -1) throw new Error(`CreateFileW failed to lock ${file}`);
  return () => {
    if (!CloseHandle(handle)) throw new Error(`CloseHandle failed for ${file}`);
  };
}
const GetTopWindow = user32.func('intptr_t __stdcall GetTopWindow(intptr_t parent)');
const GetWindow = user32.func('intptr_t __stdcall GetWindow(intptr_t hwnd, uint32 cmd)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)');
const GetWindowThreadProcessId = user32.func(
  'uint32 __stdcall GetWindowThreadProcessId(intptr_t hwnd, _Out_ uint32 *pid)'
);
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr_t hwnd, _Out_ RECT *rect)');

const GetClassNameW = user32.func(
  'int __stdcall GetClassNameW(intptr_t hwnd, _Out_ char16_t *name, int length)'
);
const PostMessageW = user32.func(
  'bool __stdcall PostMessageW(intptr_t hwnd, uint32 message, uintptr_t wparam, intptr_t lparam)'
);
const GetDlgItem = user32.func('intptr_t __stdcall GetDlgItem(intptr_t dialog, int id)');
const IsWindowEnabled = user32.func('bool __stdcall IsWindowEnabled(intptr_t hwnd)');
const GetWindowTextW = user32.func(
  'int __stdcall GetWindowTextW(intptr_t hwnd, _Out_ char16_t *text, int length)'
);

const TH32CS_SNAPPROCESS = 0x2;
const GW_HWNDNEXT = 2;
const WM_COMMAND = 0x111;

/** @returns {{ pid: number, parent: number, name: string }[]} */
export function listProcesses() {
  const snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  const found = [];
  try {
    const entry = { dwSize: koffi.sizeof(PROCESSENTRY32W), szExeFile: '' };
    for (let ok = Process32FirstW(snapshot, entry); ok; ok = Process32NextW(snapshot, entry)) {
      found.push({
        pid: entry.th32ProcessID,
        parent: entry.th32ParentProcessID,
        name: entry.szExeFile.split('\0')[0],
      });
    }
  } finally {
    CloseHandle(snapshot);
  }
  return found;
}

function* visibleWindows(pids) {
  const owner = [0];
  const seen = new Set();
  for (let hwnd = GetTopWindow(0); hwnd; hwnd = GetWindow(hwnd, GW_HWNDNEXT)) {
    if (seen.has(hwnd)) break;
    seen.add(hwnd);
    if (!GetWindowThreadProcessId(hwnd, owner)) continue;
    if (pids.has(owner[0]) && IsWindowVisible(hwnd)) yield hwnd;
  }
}

/** 这些进程里有没有露在桌面上的窗口；minWidth 用来排除消息窗口和托盘小窗 */
export function hasVisibleWindow(pids, minWidth) {
  for (const hwnd of visibleWindows(pids)) {
    const rect = {};
    GetWindowRect(hwnd, rect);
    if (rect.right - rect.left >= minWidth && rect.bottom > rect.top) return true;
  }
  return false;
}

export const BUTTON = { ok: 1, cancel: 2, retry: 4 };

function windowString(hwnd, read) {
  const buffer = Buffer.alloc(512);
  const length = read(hwnd, buffer, buffer.length / 2);
  return buffer.toString('utf16le', 0, length * 2);
}

const GetDlgCtrlID = user32.func('int __stdcall GetDlgCtrlID(intptr_t hwnd)');
const GetWindowLongW = user32.func('int __stdcall GetWindowLongW(intptr_t hwnd, int index)');
const GetWindowLongPtrW = user32.func(
  'intptr_t __stdcall GetWindowLongPtrW(intptr_t hwnd, int index)'
);

export function describeWindows(pid) {
  return Array.from(visibleWindows(new Set([pid])), (hwnd) => {
    const buttons = {};
    for (const [key, id] of Object.entries(BUTTON)) {
      const item = GetDlgItem(hwnd, id);
      if (item)
        buttons[key] = {
          id: GetDlgCtrlID(item),
          visible: IsWindowVisible(item),
          enabled: IsWindowEnabled(item),
          style: Number(GetWindowLongPtrW(item, -16)).toString(16),
        };
    }
    const children = [];
    for (let child = GetWindow(hwnd, 5); child; child = GetWindow(child, 2)) {
      children.push({
        hwnd: Number(child).toString(16),
        id: GetDlgCtrlID(child),
        class: windowString(child, GetClassNameW),
        text: windowString(child, GetWindowTextW),
        visible: IsWindowVisible(child),
        enabled: IsWindowEnabled(child),
        style: Number(GetWindowLongW(child, -16)).toString(16),
      });
    }
    return {
      hwnd: Number(hwnd).toString(16),
      title: windowString(hwnd, GetWindowTextW),
      className: windowString(hwnd, GetClassNameW),
      enabled: IsWindowEnabled(hwnd),
      style: Number(GetWindowLongPtrW(hwnd, -16)).toString(16),
      buttons,
      children,
    };
  });
}

/** NSIS 进度窗也是 #32770，按可用的按钮区分；NSIS 的 MB_OK 按钮控件 ID 是 2，不是 Win32 的 IDOK。 */
export function dialogButton(pid, button) {
  for (const hwnd of visibleWindows(new Set([pid]))) {
    if (windowString(hwnd, GetClassNameW) !== '#32770' || !IsWindowEnabled(hwnd)) continue;
    const buttons = [];
    for (let child = GetWindow(hwnd, 5); child; child = GetWindow(child, 2)) {
      if (windowString(child, GetClassNameW) !== 'Button') continue;
      if (!IsWindowVisible(child) || !IsWindowEnabled(child)) continue;
      buttons.push({ hwnd: child, id: GetDlgCtrlID(child) });
    }
    let target;
    if (button === BUTTON.ok) {
      if (buttons.length === 1) target = buttons[0];
    } else if (button === BUTTON.retry) {
      target = buttons.find((item) => item.id === 4);
    } else if (buttons.some((item) => item.id === 4)) {
      target = buttons.find((item) => item.id === 2);
    }
    if (!target) continue;
    return () => {
      if (!PostMessageW(hwnd, WM_COMMAND, target.id, target.hwnd))
        throw new Error(`Cannot post button ${target.id}`);
    };
  }
}
