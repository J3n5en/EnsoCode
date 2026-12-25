import { NO_OUTPUT_PROMPT_INSTRUCTION, NO_OUTPUT_SENTINEL } from '@shared/noOutputSentinel';
import { describe, expect, it } from 'vitest';
import {
  appendNoOutputInstruction,
  formatNoOutputAuditDetail,
  isNoOutputSecretaryTurn,
} from './patrol';
import { formatSessionUpdates } from './results';

describe('secretary patrol no-output helpers', () => {
  it('puts NO_OUTPUT_PROMPT_INSTRUCTION on the stalled line the secretary receives', () => {
    const detail = formatSessionUpdates([
      {
        key: 'c1|stalled|1',
        at: 1,
        kind: 'stalled',
        conversationId: 'c1',
        secretaryConversationId: 'sec1',
        text: '自动巡检：目标还没完成，会话却已空闲 5 分钟',
      },
    ])
      .split('\n')
      .find((line) => line.includes('session:c1'));
    expect(detail).toContain('自动巡检');
    expect(detail).toContain(NO_OUTPUT_PROMPT_INSTRUCTION);
  });

  it('appends NO_OUTPUT_PROMPT_INSTRUCTION idempotently', () => {
    const once = appendNoOutputInstruction('检查磁盘');
    expect(once).toContain(NO_OUTPUT_SENTINEL);
    expect(appendNoOutputInstruction(once)).toBe(once);
  });

  it('intercepts multilingual sentinel replies only for background/scheduled turns', () => {
    const scheduleUser = '<secretary-schedule>\n- [schedule] 巡检：检查磁盘\n</secretary-schedule>';
    const updatesUser = '<session-updates>\n- [stalled session:c1] 自动巡检\n</session-updates>';

    expect(isNoOutputSecretaryTurn({ userText: scheduleUser, assistantText: '(no output)' })).toBe(
      true
    );
    expect(isNoOutputSecretaryTurn({ userText: updatesUser, assistantText: '**无输出。**' })).toBe(
      true
    );
    expect(isNoOutputSecretaryTurn({ userText: scheduleUser, assistantText: '「出力なし」' })).toBe(
      true
    );
    expect(isNoOutputSecretaryTurn({ userText: '', assistantText: '無輸出', delivery: true })).toBe(
      true
    );
  });

  it('never intercepts user-typed turns or substantive background replies', () => {
    const scheduleUser = '<secretary-schedule>\n- [schedule] 巡检：检查磁盘\n</secretary-schedule>';

    expect(
      isNoOutputSecretaryTurn({ userText: '帮我查一下磁盘', assistantText: '(no output)' })
    ).toBe(false);
    expect(
      isNoOutputSecretaryTurn({
        userText: '帮我查一下磁盘',
        assistantText: '(no output)',
        delivery: true,
      })
    ).toBe(false);
    expect(
      isNoOutputSecretaryTurn({ userText: scheduleUser, assistantText: '无输出，但是磁盘快满了' })
    ).toBe(false);
    expect(
      isNoOutputSecretaryTurn({
        userText: scheduleUser,
        assistantText: 'There is no output from tests because build failed',
      })
    ).toBe(false);
  });

  it('formats structured audit detail with suppressed: no-output', () => {
    expect(JSON.parse(formatNoOutputAuditDetail({ sessionIds: ['c1', 'c2'] }))).toEqual({
      suppressed: 'no-output',
      sessionIds: ['c1', 'c2'],
    });
    expect(JSON.parse(formatNoOutputAuditDetail())).toEqual({
      suppressed: 'no-output',
    });
  });
});
