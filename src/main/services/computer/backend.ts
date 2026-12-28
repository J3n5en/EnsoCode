import type { AxTreeNode } from '@shared/computer/axTree';
import type { SourceRect } from '@shared/computer/remoteScreen';
import type {
  ComputerAppIdentity,
  ComputerCapabilities,
  ComputerDisplayInfo,
  ComputerWindowInfo,
  TypingVerificationResult,
} from '@shared/computer/types';
import type { WindowPlacementOptions, WindowPlacementResult } from './windowPlacement';

export interface PointerOptions {
  button?: string;
  count?: number;
  modifiers?: string[];
  delivery?: 'background' | 'foreground';
  /** Skip post-typing AX verification sleep for interactive human input (default true). */
  verify?: boolean;
  /** 人在键盘上打的：按真实按键交给电脑当前的输入法；当前布局打不出的字符仍按文字发 */
  keepInputMethod?: boolean;
  /** 只许落在锁屏界面：投递那一刻不满足、或系统已解锁就抛错，不发出 */
  onlyWhileLocked?: () => boolean;
}

/** 点击实际走的路径：可 press 的控件走 AXPress，其余为合成事件 */
export interface ClickOutcome {
  via: 'axPress' | 'synthetic' | 'hid';
}

export interface InputOutcome {
  /** 后台输入时的提醒（例如输入法可能截获了按键），原样回给模型 */
  note?: string;
  /** 打字结果三态校验：landed=确认落入；failed=确认未落入/被静默丢弃；unverifiable=无法核验 */
  verification?: TypingVerificationResult;
}

export type TargetApp = ComputerAppIdentity & { pid: number };

export interface AxSnapshotOptions {
  maxDepth?: number;
  all?: boolean;
  root?: string;
}

export interface CaptureBytes {
  png: Buffer;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  originX: number;
  originY: number;
  target: string;
}

export interface DesktopBackend {
  capabilities(): Promise<ComputerCapabilities>;
  /** 一次 run 收尾（输入已投递完）：恢复 run 期间临时改动的系统状态，如输入法 */
  endRun?(): Promise<void>;
  /** 应用退出 / 宿主关闭：收尾所有合成焦点与 AX 打开声明 */
  releaseAll?(): void;
  /** 窗口或 AX ref 所属 app 的规范身份；Main 据此授权与加锁，不信任 guest 传入的路径 */
  appForTarget?(target: string): Promise<TargetApp | null>;
  appForRef?(ref: string): Promise<TargetApp | null>;
  /** ref 登记在哪个窗口（或 desktop） */
  targetForRef?(ref: string): string;
  /** desktop 级前台输入实际会落到的 app：有落点时取该点最上层窗口，否则取系统前台 */
  appForDesktopInput?(input: { point?: { x: number; y: number } }): Promise<TargetApp | null>;
  /** windows() 不含的高层级浮层（系统密码框、菜单、程序坞）的归属；给落点时只取盖住该点的 */
  overlayApps?(point?: { x: number; y: number }): Promise<TargetApp[]>;
  displays(): Promise<ComputerDisplayInfo[]>;
  windows(): Promise<ComputerWindowInfo[]>;
  capture(target: string, maxWidth: number, maxHeight: number): Promise<CaptureBytes>;
  click(
    target: string,
    screenX: number,
    screenY: number,
    opts?: PointerOptions
    // biome-ignore lint/suspicious/noConfusingVoidType: 不报告路径的后端（Windows、测试）直接返回 void
  ): Promise<ClickOutcome | void>;
  move(target: string, screenX: number, screenY: number, opts?: PointerOptions): Promise<void>;
  drag(
    target: string,
    points: Array<{ x: number; y: number }>,
    opts?: PointerOptions
  ): Promise<void>;
  /** 真人按住左键拖动的一步，走真实鼠标。`release` 不检查落点，也不因权限抛错：什么时候都要能松开 */
  dragStep(step: 'press' | 'move' | 'release', screenX: number, screenY: number): Promise<void>;
  scroll(
    target: string,
    screenX: number,
    screenY: number,
    dx: number,
    dy: number,
    opts?: PointerOptions
  ): Promise<void>;
  // biome-ignore lint/suspicious/noConfusingVoidType: 没有提醒的后端直接返回 void
  typeText(target: string, text: string, opts?: PointerOptions): Promise<InputOutcome | void>;
  // biome-ignore lint/suspicious/noConfusingVoidType: 同上
  keyChord(target: string, keys: string[], opts?: PointerOptions): Promise<InputOutcome | void>;
  raise(windowId: string): Promise<void>;
  /** 移动并缩放指定窗口，落定后返回（macOS / Windows） */
  placeWindow?(
    windowId: string,
    rect: SourceRect,
    opts?: WindowPlacementOptions
  ): Promise<WindowPlacementResult>;
  /** 优雅关闭指定窗口（如 Windows WM_CLOSE，绝不强杀进程） */
  closeWindow?(windowId: string): Promise<boolean>;
  launchApp(name: string, opts?: { pane?: string }): Promise<void>;
  /** root 给定时只展开该 ref 的子树（target 取 root 登记的窗口） */
  axSnapshot(target: string, opts?: AxSnapshotOptions): Promise<AxTreeNode[]>;
  axQuery(
    target: string,
    query: {
      role?: string;
      title?: string;
      value?: string;
      description?: string;
      limit?: number;
    }
  ): Promise<AxTreeNode[]>;
  axElementAt(screenX: number, screenY: number): Promise<AxTreeNode | null>;
  axFocused(): Promise<AxTreeNode | null>;
  /** 供打字三态校验探测目标当前焦点元素（不推进外部 ref 代，不改变焦点） */
  axFocusedForTarget?(target: string): Promise<AxTreeNode | null>;
  /** 刚点的这一点是不是落进了能打字的地方；仅 macOS 提供 */
  inputAt?(point: { x: number; y: number }): Promise<boolean>;
  axNode(ref: string): Promise<AxTreeNode>;
  axAttributes(ref: string): Promise<Array<[string, string]>>;
  axChildren(ref: string): Promise<AxTreeNode[]>;
  axParent(ref: string): Promise<AxTreeNode | null>;
  axPerform(ref: string, action: string): Promise<void>;
  axSetValue(ref: string, value: string): Promise<void>;
  axFocus(ref: string): Promise<void>;
  axClick(ref: string, opts?: PointerOptions): Promise<void>;
  clipboardRead(): Promise<string>;
  clipboardWrite(text: string): Promise<void>;
}
