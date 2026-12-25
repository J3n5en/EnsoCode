import type { AxTreeNode } from '@shared/computer/axTree';
import { describe, expect, it } from 'vitest';
import { verifyTyping } from './typingVerification';

function textField(value?: string, extra: Partial<AxTreeNode> = {}): AxTreeNode {
  return {
    ref: 'e1',
    role: 'AXTextField',
    ...(value !== undefined ? { value } : {}),
    pid: 42,
    windowId: 10,
    ...extra,
  };
}

describe('verifyTyping 三态校验', () => {
  it('空文本直接返回 landed', () => {
    expect(
      verifyTyping({
        text: '',
        delivery: 'background',
        before: { axAvailable: false, element: null },
        after: { axAvailable: false, element: null },
      })
    ).toMatchObject({ status: 'landed' });
  });

  it('文本框内容增长并包含输入文本：返回 landed', () => {
    const emptyToFilled = verifyTyping({
      text: 'hello',
      delivery: 'background',
      before: { axAvailable: true, element: textField(undefined) },
      after: { axAvailable: true, element: textField('hello') },
      targetPid: 42,
      targetWindowId: 10,
    });
    expect(emptyToFilled.status).toBe('landed');

    const appended = verifyTyping({
      text: ' world',
      delivery: 'background',
      before: { axAvailable: true, element: textField('hello') },
      after: { axAvailable: true, element: textField('hello world') },
      targetPid: 42,
      targetWindowId: 10,
    });
    expect(appended.status).toBe('landed');

    // 自动大写/格式化场景也能识别 landed
    const formatted = verifyTyping({
      text: '4',
      delivery: 'foreground',
      before: { axAvailable: true, element: textField('123') },
      after: { axAvailable: true, element: textField('1,234') },
    });
    expect(formatted.status).toBe('landed');
  });

  it('后台非 key 窗口静默丢弃按键（文本框值未变）：返回 failed', () => {
    const emptyUnchanged = verifyTyping({
      text: 'hello',
      delivery: 'background',
      before: { axAvailable: true, element: textField(undefined) },
      after: { axAvailable: true, element: textField(undefined) },
      targetPid: 42,
      targetWindowId: 10,
    });
    expect(emptyUnchanged.status).toBe('failed');
    expect(emptyUnchanged.reason).toMatch(/dropped|not be key/i);

    const existingUnchanged = verifyTyping({
      text: 'more',
      delivery: 'background',
      before: { axAvailable: true, element: textField('existing') },
      after: { axAvailable: true, element: textField('existing') },
      targetPid: 42,
      targetWindowId: 10,
    });
    expect(existingUnchanged.status).toBe('failed');
  });

  it('焦点元素落在同应用的另一个窗口（目标窗口不是 key）：返回 failed', () => {
    const wrongWindow = verifyTyping({
      text: 'hello',
      delivery: 'background',
      before: { axAvailable: true, element: textField('', { windowId: 99 }) },
      after: { axAvailable: true, element: textField('hello', { windowId: 99 }) },
      targetPid: 42,
      targetWindowId: 10,
    });
    expect(wrongWindow.status).toBe('failed');
    expect(wrongWindow.reason).toMatch(/window 99.*not target window 10/i);
  });

  it('焦点元素落在其它进程：返回 failed', () => {
    const wrongPid = verifyTyping({
      text: 'hello',
      delivery: 'foreground',
      before: { axAvailable: true, element: textField('', { pid: 100 }) },
      after: { axAvailable: true, element: textField('hello', { pid: 100 }) },
      targetPid: 42,
      targetWindowId: 10,
    });
    expect(wrongPid.status).toBe('failed');
    expect(wrongPid.reason).toMatch(/process 100.*not target process 42/i);
  });

  it('AX 不可用、密码框、非文本控件或无焦点元素：返回 unverifiable', () => {
    expect(
      verifyTyping({
        text: 'hello',
        delivery: 'background',
        before: { axAvailable: false, element: null },
        after: { axAvailable: false, element: null },
      }).status
    ).toBe('unverifiable');

    expect(
      verifyTyping({
        text: 'secret',
        delivery: 'foreground',
        before: { axAvailable: true, element: textField(undefined, { role: 'AXSecureTextField' }) },
        after: { axAvailable: true, element: textField(undefined, { role: 'AXSecureTextField' }) },
      }).status
    ).toBe('unverifiable');

    expect(
      verifyTyping({
        text: 'hello',
        delivery: 'background',
        before: { axAvailable: true, element: { ref: 'e2', role: 'AXWebArea' } },
        after: { axAvailable: true, element: { ref: 'e2', role: 'AXWebArea' } },
      }).status
    ).toBe('unverifiable');

    expect(
      verifyTyping({
        text: 'hello',
        delivery: 'background',
        before: { axAvailable: true, element: null },
        after: { axAvailable: true, element: null },
      }).status
    ).toBe('unverifiable');
  });

  it('含回车的输入在提交清空时不误报 failed', () => {
    const submitted = verifyTyping({
      text: 'hello\n',
      delivery: 'background',
      before: { axAvailable: true, element: textField('') },
      after: { axAvailable: true, element: textField('') },
      targetPid: 42,
      targetWindowId: 10,
    });
    expect(submitted.status).toBe('unverifiable');
  });
});
