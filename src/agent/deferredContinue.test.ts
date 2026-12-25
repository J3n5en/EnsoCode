import type { ProjectedMessage, ProjectedPart } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import {
  DEFERRED_CONTINUE_NUDGE,
  MAX_DEFERRED_CONTINUES,
  shouldAutoContinueDeferredTurn,
} from './deferredContinue';

function assistant(content: ProjectedPart[], stopReason?: string): ProjectedMessage {
  return {
    role: 'assistant',
    content,
    ...(stopReason ? { stopReason } : {}),
  };
}

function reply(text: string, stopReason?: string): ProjectedMessage {
  return assistant([{ type: 'text', text }], stopReason);
}

describe('shouldAutoContinueDeferredTurn', () => {
  it('命中英文行动承诺短语时触发自动续推', () => {
    for (const text of [
      'Let me check the configuration file.',
      "I'll inspect src/agent/supervisor.ts now.",
      'I am going to read the failing test first.',
      'Next, I will run the unit tests to verify.',
      'Checking the error logs now...',
      'Inspecting the workspace files.',
      'Looking into the crash report.',
      'On it.',
      'Working on it.',
      'Taking a look.',
    ]) {
      expect(shouldAutoContinueDeferredTurn(reply(text)), text).toBe(true);
    }
  });

  it('命中中文行动承诺短语时触发自动续推', () => {
    for (const text of [
      '我来看一下这个文件。',
      '我先查一下报错原因。',
      '接下来我来修复这个问题。',
      '下面我来运行测试确认结果。',
      '让我先看一下日志。',
      '我这就去排查一下。',
      '正在查看配置文件。',
    ]) {
      expect(shouldAutoContinueDeferredTurn(reply(text)), text).toBe(true);
    }
  });

  it('以行动前导冒号结尾时触发自动续推，但排除总结标题冒号与 URL', () => {
    expect(shouldAutoContinueDeferredTurn(reply('Let me check these files:'))).toBe(true);
    expect(shouldAutoContinueDeferredTurn(reply('我先看一下这几个文件：'))).toBe(true);
    expect(shouldAutoContinueDeferredTurn(reply('Summary:'))).toBe(false);
    expect(shouldAutoContinueDeferredTurn(reply('总结：'))).toBe(false);
    expect(shouldAutoContinueDeferredTurn(reply('See https://'))).toBe(false);
  });

  it('严格排除问句与确认请求', () => {
    for (const text of [
      'Let me check — should I modify the file?',
      'Would you like me to inspect the logs?',
      '我先查一下可以吗？',
      '需要我继续排查这个问题吗？',
      '请确认是否要继续执行。',
    ]) {
      expect(shouldAutoContinueDeferredTurn(reply(text)), text).toBe(false);
    }
  });

  it('严格排除条件式语句与依赖用户确认的提议', () => {
    for (const text of [
      "If you want, I'll check the configuration file.",
      "Let me know if you'd like me to inspect the logs.",
      'Once you confirm, I will run the migration.',
      '如果你需要，我来看一下这个文件。',
      '等你确认后我再修改配置。',
      '如有需要，我可以帮你排查。',
    ]) {
      expect(shouldAutoContinueDeferredTurn(reply(text)), text).toBe(false);
    }
  });

  it('严格排除明确收尾、移交、过去完成态与代码块结尾', () => {
    for (const text of [
      'All done! Feel free to reach out if you need anything else.',
      'Changes are ready for your review.',
      '已完成修改，请查看。',
      '以上就是本次修复的全部内容。',
      '我已经检查了配置文件，没有发现异常。',
      '刚才查看了日志，确认已经修复。',
      'Here is the snippet:\n```ts\nconsole.log("ok");\n```',
    ]) {
      expect(shouldAutoContinueDeferredTurn(reply(text)), text).toBe(false);
    }
  });

  it('普通的完成汇报、用法说明与等待外部结果都不续推', () => {
    for (const text of [
      // 完成汇报
      '我修复了登录页的跳转问题。',
      '我修改了三个文件，测试全部通过。',
      '我运行了测试，全部通过。',
      '我检查了配置，没有发现异常。',
      '现在运行正常。',
      '我没有运行测试，因为环境缺少依赖。',
      '我要改的地方只有一处，就是第 12 行。',
      'Fixing this requires a schema change.',
      'Running the tests now passes.',
      'The cause was reading the config twice.',
      'The server restarts after updating the config.',
      // 给用户的用法说明
      '接下来运行 pnpm dev 就能看到效果。',
      '先运行 pnpm install，再运行 pnpm dev。',
      '建议先检查网络。',
      'You can verify it by running the app.',
      // 在等别的事：后台任务、CI、用户
      '构建正在运行，完成后会自动通知。',
      'CI 正在运行，等结果出来我再处理。',
      '有问题我再改。',
      "The build is running in the background; I'll check the results when it finishes.",
      "I'll update you when CI finishes.",
      'I will run the migration after you merge the PR.',
      "Say the word and I'll implement it.",
    ]) {
      expect(shouldAutoContinueDeferredTurn(reply(text)), text).toBe(false);
    }
  });

  it('受阻、做不了、以后再说、等用户指定对象：都不是马上要动手', () => {
    for (const text of [
      '我需要修改权限才能继续。',
      '我要读取的文件不存在，所以跳过了。',
      '今天先到这里，明天我继续排查。',
      '我就查到这些。',
      "Fixed. I'll open a follow-up issue later.",
      "I'll read any file you point me to.",
    ]) {
      expect(shouldAutoContinueDeferredTurn(reply(text)), text).toBe(false);
    }
    for (const text of [
      '我这就去改。',
      '我来查一下原因：',
      '让我检查一下配置文件。',
      '我需要先读取配置文件，然后修改它。',
      "I'll start by reading the config.",
      'Now let me look at the config.',
    ]) {
      expect(shouldAutoContinueDeferredTurn(reply(text)), text).toBe(true);
    }
  });

  it('末句才算数：前文的完成汇报不挡住末句的行动承诺，反过来也不误触发', () => {
    expect(shouldAutoContinueDeferredTurn(reply('我修改了配置。接下来我来运行测试。'))).toBe(true);
    expect(shouldAutoContinueDeferredTurn(reply('我先看一下日志。日志里没有报错。'))).toBe(false);
  });

  it('Plan 模式下禁止自动续推', () => {
    expect(
      shouldAutoContinueDeferredTurn(reply('Let me check the files:'), { isPlanMode: true })
    ).toBe(false);
    expect(
      shouldAutoContinueDeferredTurn(reply('接下来我来修改代码。'), { isPlanMode: true })
    ).toBe(false);
  });

  it('忽略空回复、工具调用、图片、错误/中止及非 assistant 消息', () => {
    expect(shouldAutoContinueDeferredTurn(undefined)).toBe(false);
    expect(
      shouldAutoContinueDeferredTurn({
        role: 'user',
        content: [{ type: 'text', text: 'Let me check:' }],
      })
    ).toBe(false);
    expect(shouldAutoContinueDeferredTurn(reply('   '))).toBe(false);
    expect(
      shouldAutoContinueDeferredTurn(
        assistant([
          { type: 'text', text: 'Let me check:' },
          { type: 'toolCall', id: 'c1', name: 'read' },
        ])
      )
    ).toBe(false);
    expect(
      shouldAutoContinueDeferredTurn(
        assistant([
          { type: 'text', text: 'Let me check:' },
          { type: 'image', data: 'AAA', mimeType: 'image/png' },
        ])
      )
    ).toBe(false);
    expect(shouldAutoContinueDeferredTurn(reply('Let me check:', 'error'))).toBe(false);
    expect(shouldAutoContinueDeferredTurn(reply('Let me check:', 'aborted'))).toBe(false);
  });

  it('导出合理的上限与简洁续推文案', () => {
    expect(MAX_DEFERRED_CONTINUES).toBe(4);
    expect(DEFERRED_CONTINUE_NUDGE).toMatch(/without invoking any tool/i);
  });
});
