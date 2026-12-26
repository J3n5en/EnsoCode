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
const GetTopWindow = user32.func('intptr_t __stdcall GetTopWindow(intptr_t parent)');
const GetWindow = user32.func('intptr_t __stdcall GetWindow(intptr_t hwnd, uint32 cmd)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)');
const GetWindowThreadProcessId = user32.func(
  'uint32 __stdcall GetWindowThreadProcessId(intptr_t hwnd, _Out_ uint32 *pid)'
);
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr_t hwnd, _Out_ RECT *rect)');

const TH32CS_SNAPPROCESS = 0x2;
const GW_HWNDNEXT = 2;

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

/** 这些进程里有没有露在桌面上的窗口；minWidth 用来排除隐藏的消息窗口和托盘小窗 */
export function hasVisibleWindow(pids, minWidth) {
  const owner = [0];
  for (let hwnd = GetTopWindow(0); hwnd; hwnd = GetWindow(hwnd, GW_HWNDNEXT)) {
    GetWindowThreadProcessId(hwnd, owner);
    if (!pids.has(owner[0]) || !IsWindowVisible(hwnd)) continue;
    const rect = {};
    GetWindowRect(hwnd, rect);
    if (rect.right - rect.left >= minWidth && rect.bottom > rect.top) return true;
  }
  return false;
}
