import type {
  ExtensionRunner,
  ExtensionUIContext,
  ExtensionUIDialogOptions,
} from '@earendil-works/pi-coding-agent';
import type { ExtensionPromptKind } from '@shared/types/agent';
import type { AskManager } from './ask';

const YES = 'Yes';
const NO = 'No';

/** 选项会原样成为卡片按钮与答复：空白项点了发不出去（卡片按空白忽略），空串与「取消」撞车，重复项分不清点的是哪个 */
function validOptions(options: unknown): options is string[] {
  return (
    Array.isArray(options) &&
    options.length > 0 &&
    options.every((option) => typeof option === 'string' && option.trim() !== '') &&
    new Set(options).size === options.length
  );
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * 把 pi 扩展的 ctx.ui.confirm / select / input 接到 Enso 的提问卡（AskManager → ask-request → AskBar）。
 * 只换这三个，notify / editor / custom / widget 等仍是 pi 的空实现：Enso 没有对应界面。
 * 不调 session.bindExtensions：它会重发 session_start 并重新发现资源，这些生命周期由 supervisor 自己驱动。
 * 超时、取消、无人值守、会话已关一律按用户取消答：confirm 得 false，select / input 得 undefined。
 */
export function bindExtensionUI(
  runner: Pick<ExtensionRunner, 'getUIContext' | 'setUIContext'>,
  asks: AskManager,
  isOpen: () => boolean
): void {
  const prompt = async (
    question: string,
    options: string[] | undefined,
    extension: { kind: ExtensionPromptKind; placeholder?: string },
    opts: ExtensionUIDialogOptions | undefined
  ): Promise<string | undefined> => {
    const signal = opts?.signal;
    if (!question.trim() || !isOpen() || signal?.aborted) return undefined;
    const timeout = opts?.timeout;
    try {
      const answer = await asks.ask(question, options, {
        ...(signal ? { signal } : {}),
        ...(typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
          ? { timeoutMs: timeout }
          : {}),
        extension,
      });
      return isOpen() && !signal?.aborted ? answer : undefined;
    } catch {
      return undefined;
    }
  };
  const ui: ExtensionUIContext = {
    ...runner.getUIContext(),
    select: async (title, options, opts) => {
      if (!validOptions(options)) return undefined;
      const choices = [...options];
      const answer = await prompt(textOf(title), choices, { kind: 'select' }, opts);
      return answer !== undefined && choices.includes(answer) ? answer : undefined;
    },
    confirm: async (title, message, opts) => {
      const question = [textOf(title), textOf(message)].filter((part) => part.trim()).join('\n\n');
      return (await prompt(question, [YES, NO], { kind: 'confirm' }, opts)) === YES;
    },
    input: async (title, placeholder, opts) => {
      const hint = textOf(placeholder);
      const answer = await prompt(
        textOf(title),
        undefined,
        { kind: 'input', ...(hint ? { placeholder: hint } : {}) },
        opts
      );
      return answer ? answer : undefined;
    },
  };
  runner.setUIContext(ui, 'rpc');
}
