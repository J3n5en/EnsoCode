import { describe, expect, it } from 'vitest';
import { prependTurnNote } from '../turnNotes';
import {
  agyCompletedHistoryFingerprint,
  agyPriorHistoryFingerprint,
  buildAgyPrompt,
  defuseAgySlashCommands,
  formatAgyReplayHistory,
  restoreAgySlashCommands,
} from './promptBuilder';

const PREAMBLE = 'You are a coding assistant running inside pi';

describe('buildAgyPrompt', () => {
  it('sends only the latest user text and images, never pi context', () => {
    const blocks = buildAgyPrompt({
      messages: [
        {
          role: 'system',
          content: `${PREAMBLE}\n<skills>secret-skill</skills>\n<rules>secret-rule</rules>\nproject_context`,
        },
        {
          role: 'custom',
          customType: 'injected',
          content: [{ type: 'text', text: 'injected custom message' }],
        },
        { role: 'user', content: [{ type: 'text', text: 'earlier question' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'earlier answer with a summary' }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'fix the bug' },
            { type: 'image', mimeType: 'image/png', data: 'abc' },
          ],
        },
      ],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: true,
      modelLabel: 'gemini-4-hydrogen',
    });
    const text = blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(text).not.toContain(PREAMBLE);
    expect(text).not.toContain('<skills>');
    expect(text).not.toContain('<rules>');
    expect(text).not.toContain('project_context');
    expect(text).not.toContain('injected custom message');
    expect(text).not.toContain('earlier question');
    expect(text).not.toContain('earlier answer');
    expect(text).toContain('<enso_instructions>');
    expect(text).toContain('EnsoCode interaction mode: Default');
    expect(text).toContain('<user_request>\nfix the bug\n</user_request>');
    expect(text).toContain(
      'you are running in EnsoCode through the Antigravity harness, as gemini-4-hydrogen'
    );
    expect(blocks).toContainEqual({ type: 'image', mimeType: 'image/png', data: 'abc' });
  });

  it('sends a slash command as the raw text and images only', () => {
    const blocks = buildAgyPrompt({
      messages: [
        { role: 'system', content: PREAMBLE },
        {
          role: 'user',
          content: [
            { type: 'text', text: '  /help' },
            { type: 'image', mimeType: 'image/jpeg', data: 'img' },
          ],
        },
      ],
      interactionMode: 'plan',
      includeInstructions: true,
      includeRuntimeInfo: true,
      modelLabel: 'm',
    });
    expect(blocks).toEqual([
      { type: 'text', text: '  /help' },
      { type: 'image', mimeType: 'image/jpeg', data: 'img' },
    ]);
  });

  it('omits instructions and runtime info until the caller asks for them', () => {
    const blocks = buildAgyPrompt({
      messages: [{ role: 'user', content: 'hello' }],
      interactionMode: 'plan',
      includeInstructions: false,
      includeRuntimeInfo: false,
      modelLabel: 'm',
    });
    expect(blocks).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('wraps plan mode with the plan instructions', () => {
    const blocks = buildAgyPrompt({
      messages: [{ role: 'user', content: 'plan this' }],
      interactionMode: 'plan',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'm',
    });
    const text = blocks[0]?.type === 'text' ? blocks[0].text : '';
    expect(text).toContain('EnsoCode interaction mode: Plan');
    expect(text).toContain('do not edit files');
    expect(text).not.toContain('interaction mode: Default');
  });

  it('explains the Enso tools only when Host MCP carries them, by the names agy shows', () => {
    const textOf = (ensoTools: string[]) => {
      const blocks = buildAgyPrompt({
        messages: [
          { role: 'system', content: `${PREAMBLE}\n<skills>s</skills>\n<rules>r</rules>` },
          { role: 'user', content: 'go' },
        ],
        interactionMode: 'default',
        includeInstructions: true,
        includeRuntimeInfo: false,
        modelLabel: 'm',
        ensoTools,
      });
      return blocks[0]?.type === 'text' ? blocks[0].text : '';
    };
    const without = textOf([]);
    expect(without).not.toContain('mcp_enso_');
    expect(without).not.toContain('`enso` MCP server');

    const full = textOf(['ask_user', 'todo', 'subagent', 'remind_me']);
    expect(full).toContain('`enso` MCP server');
    for (const name of ['ask_user', 'todo', 'subagent', 'remind_me']) {
      expect(full).toContain(`mcp_enso_${name}`);
    }
    expect(full.indexOf('mcp_enso_todo')).toBeLessThan(full.indexOf('<user_request>'));
    expect(full).not.toContain(PREAMBLE);
    expect(full).not.toContain('<skills>');
    expect(full).not.toContain('<rules>');

    const todoOnly = textOf(['todo']);
    expect(todoOnly).toContain('mcp_enso_todo');
    expect(todoOnly).not.toContain('mcp_enso_ask_user');
    expect(todoOnly).not.toContain('mcp_enso_subagent');
  });

  it('routes subagents to the Enso tool, never native ones, only when subagent is exposed', () => {
    const textOf = (ensoTools: string[]) => {
      const blocks = buildAgyPrompt({
        messages: [{ role: 'user', content: 'go' }],
        interactionMode: 'default',
        includeInstructions: true,
        includeRuntimeInfo: false,
        modelLabel: 'm',
        ensoTools,
      });
      return blocks[0]?.type === 'text' ? blocks[0].text : '';
    };
    const withSubagent = textOf(['subagent', 'workflow', 'todo']);
    expect(withSubagent).toContain(
      'Subagents, delegation and parallel work: always use `mcp_enso_subagent`'
    );
    expect(withSubagent).toContain('`mcp_enso_workflow` when a workflow was asked');
    expect(withSubagent).toContain('Never use your native `invoke_subagent`/`manage_subagents`');
    expect(withSubagent).toContain(
      'Fall back to native subagents only when no `mcp_enso_subagent`'
    );
    expect(withSubagent).toContain(
      'Enso tools may load late. Try the name once before you call it absent.'
    );
    expect(withSubagent).toContain(
      'As a subagent or child, do the work yourself. Start no subagents unless your task says to.'
    );

    const subagentOnly = textOf(['subagent']);
    expect(subagentOnly).toContain('always use `mcp_enso_subagent`');
    expect(subagentOnly).not.toContain('mcp_enso_workflow');

    for (const tools of [['todo', 'ask_user'], ['workflow'], []]) {
      const text = textOf(tools);
      expect(text).not.toContain('invoke_subagent');
      expect(text).not.toContain('always use `mcp_enso_subagent`');
    }
  });

  it('lists the core tools by name and points to search / call for the lazy rest', () => {
    const textOf = (ensoTools: string[]) => {
      const blocks = buildAgyPrompt({
        messages: [{ role: 'user', content: 'go' }],
        interactionMode: 'default',
        includeInstructions: true,
        includeRuntimeInfo: false,
        modelLabel: 'm',
        ensoTools,
      });
      return blocks[0]?.type === 'text' ? blocks[0].text : '';
    };
    const text = textOf(['subagent', 'todo', 'enso_tool_search', 'enso_tool_call']);
    expect(text).toContain(
      'EnsoCode tools come from the `enso` MCP server: `mcp_enso_subagent`, `mcp_enso_todo`.'
    );
    expect(text).toContain(
      '- Other EnsoCode tools (plugins and MCP servers EnsoCode connects to) are not listed: find them with `mcp_enso_enso_tool_search` and call them with `mcp_enso_enso_tool_call`.'
    );
    expect(textOf(['subagent', 'todo'])).not.toContain('enso_tool_search');
    // 只有懒加载工具
    const lazyOnly = textOf(['enso_tool_search', 'enso_tool_call']);
    expect(lazyOnly).toContain('EnsoCode tools come from the `enso` MCP server.');
    expect(lazyOnly).toContain('`mcp_enso_enso_tool_search`');
  });

  it('passes a one-off turn note prefixed to the user text through unchanged', () => {
    // 一次性提示（无人值守开关等）由 supervisor 前置到用户文字，原样随本轮发给 agy
    const note =
      '<unattended>\nUnattended mode is ON: this session has no human watching it.\n</unattended>';
    const noted = buildAgyPrompt({
      messages: [{ role: 'user', content: prependTurnNote(note, 'go on') }],
      interactionMode: 'default',
      includeInstructions: false,
      includeRuntimeInfo: false,
      modelLabel: 'm',
    });
    expect(noted).toEqual([{ type: 'text', text: `${note}\n\ngo on` }]);
  });

  it('puts the Enso system append inside the instructions, before the request', () => {
    const blocks = buildAgyPrompt({
      messages: [{ role: 'user', content: 'chart it' }],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'm',
      systemAppend: '# Rich visualizations\n- ```html-viz',
    });
    const text = blocks[0]?.type === 'text' ? blocks[0].text : '';
    const start = text.indexOf('<enso_instructions>');
    const append = text.indexOf('# Rich visualizations');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(append).toBeGreaterThan(start);
    expect(append).toBeLessThan(text.indexOf('</enso_instructions>'));
    expect(text).toContain('<user_request>\nchart it\n</user_request>');

    const bare = buildAgyPrompt({
      messages: [{ role: 'user', content: 'chart it' }],
      interactionMode: 'default',
      includeInstructions: false,
      includeRuntimeInfo: false,
      modelLabel: 'm',
      systemAppend: '# Rich visualizations',
    });
    expect(bare).toEqual([{ type: 'text', text: 'chart it' }]);
  });

  it('defuses built-in slash commands inside prose and systemAppend, and restores them in tool args', () => {
    const escaped = defuseAgySlashCommands(
      'Discuss /plan and /learn here, keep /learn, and /usr/local/plan intact'
    );
    expect(escaped).toBe(
      'Discuss /\u2060plan and /\u2060learn here, keep /learn, and /usr/local/plan intact'
    );
    expect(
      restoreAgySlashCommands({
        cmd: escaped,
        nested: ['/\u2060goal'],
      })
    ).toEqual({
      cmd: 'Discuss /plan and /learn here, keep /learn, and /usr/local/plan intact',
      nested: ['/goal'],
    });
  });

  it('computes matching prior/completed history fingerprints and formats bounded replay context', () => {
    const turn1Done = [
      { role: 'user', content: 'explain foo' },
      { role: 'assistant', content: [{ type: 'text', text: 'Part 1. ' }] },
      { role: 'toolResult', content: [{ type: 'text', text: 'file contents' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Part 2.' }] },
    ];
    const completedFp = agyCompletedHistoryFingerprint(turn1Done);
    expect(completedFp).not.toBe('');

    const turn2Incoming = [...turn1Done, { role: 'user', content: 'now fix bar' }];
    expect(agyPriorHistoryFingerprint(turn2Incoming)).toBe(completedFp);

    // 连续多条合并插话（batchSteering 一次送入多条尾部 user）仍与上一轮结束指纹一致
    const batchedSteers = [
      ...turn1Done,
      { role: 'user', content: 'steer 1' },
      { role: 'user', content: 'steer 2' },
    ];
    expect(agyPriorHistoryFingerprint(batchedSteers)).toBe(completedFp);

    // 用户编辑了第一条提问：指纹立即变化
    const edited = [
      { role: 'user', content: 'explain baz instead' },
      ...turn1Done.slice(1),
      { role: 'user', content: 'now fix bar' },
    ];
    expect(agyPriorHistoryFingerprint(edited)).not.toBe(completedFp);

    const replay = formatAgyReplayHistory(turn2Incoming);
    expect(replay).toContain('[User]\nexplain foo');
    expect(replay).toContain('Part 1.');
    expect(replay).toContain('Part 2.');
    const blocks = buildAgyPrompt({
      messages: turn2Incoming,
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'm',
      replayHistory: replay,
    });
    const rendered = blocks[0]?.type === 'text' ? blocks[0].text : '';
    expect(rendered).toContain('<conversation_history>');
    expect(rendered).toContain('explain foo');
    expect(rendered).toContain('<user_request>\nnow fix bar\n</user_request>');
  });

  it('ignores injected <turn_context> / memory / pasted_text blocks when computing history fingerprints and replay history', () => {
    const rawSettled = [
      {
        role: 'user',
        content: [
          { type: 'text', text: '这个也改改' },
          { type: 'image', mimeType: 'image/png', data: 'IMG_1' },
        ],
      },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'r1', name: 'read_file' }] },
      { role: 'toolResult', toolName: 'read_file', content: [{ type: 'text', text: 'ok' }] },
      { role: 'assistant', content: [{ type: 'text', text: '已修改。' }] },
      {
        role: 'user',
        content: [{ type: 'image', mimeType: 'image/png', data: 'IMG_ONLY' }],
      },
      { role: 'assistant', content: [{ type: 'text', text: '收到截图。' }] },
    ];
    const completedFp = agyCompletedHistoryFingerprint(rawSettled);

    const hookedNextTurn = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '这个也改改\n\n<turn_context>\nCurrent local time: 2026-12-29T18:27:24+08:00 (Asia/Shanghai)\n</turn_context>\n\n<memory_turn_recall>\n- mem.md\n</memory_turn_recall>',
          },
          { type: 'image', mimeType: 'image/png', data: 'IMG_1' },
        ],
      },
      rawSettled[1]!,
      rawSettled[2]!,
      rawSettled[3]!,
      {
        role: 'user',
        content: [
          { type: 'image', mimeType: 'image/png', data: 'IMG_ONLY' },
          {
            type: 'text',
            text: '<turn_context>\nCurrent local time: 2026-12-29T18:27:36+08:00 (Asia/Shanghai)\n</turn_context>',
          },
        ],
      },
      rawSettled[5]!,
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '继续\n\n<turn_context>\nCurrent local time: 2026-12-29T18:30:28+08:00 (Asia/Shanghai)\n</turn_context>',
          },
        ],
      },
    ];

    expect(agyPriorHistoryFingerprint(hookedNextTurn)).toBe(completedFp);
    const replay = formatAgyReplayHistory(hookedNextTurn) ?? '';
    expect(replay).toContain('[User]\n这个也改改');
    expect(replay).not.toContain('<turn_context>');
    expect(replay).not.toContain('<memory_turn_recall>');
  });

  it('preserves images and text across all consecutive trailing user messages in buildAgyPrompt', () => {
    const blocks = buildAgyPrompt({
      messages: [
        { role: 'user', content: 'initial request' },
        { role: 'assistant', content: [{ type: 'text', text: 'working' }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: '' },
            { type: 'image', mimeType: 'image/png', data: 'STEER_IMG_B64' },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'text', text: '照这张图改顶部栏' }],
        },
      ],
      interactionMode: 'default',
      includeInstructions: false,
      includeRuntimeInfo: false,
      modelLabel: 'gemini-4-neon',
    });

    expect(blocks).toEqual([
      { type: 'text', text: '照这张图改顶部栏' },
      { type: 'image', mimeType: 'image/png', data: 'STEER_IMG_B64' },
    ]);
  });

  it('strips hyphenated <pasted-text> blocks and pruned historical image placeholders without false fingerprint divergence', () => {
    const rawSettled = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '看这段粘贴 @/tmp/sessions/pasted-text/id/abcd1234/pasted-text.txt',
          },
          { type: 'image', mimeType: 'image/png', data: 'IMG_TURN_1' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: '收到第 1 轮。' }] },
      {
        role: 'user',
        content: [{ type: 'image', mimeType: 'image/png', data: 'IMG_TURN_2' }],
      },
      { role: 'assistant', content: [{ type: 'text', text: '收到第 2 轮。' }] },
    ];
    const completedFp = agyCompletedHistoryFingerprint(rawSettled);

    const turn3Hooked = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              '看这段粘贴 @/tmp/sessions/pasted-text/id/abcd1234/pasted-text.txt' +
              '\n\n<turn_context>\nCurrent local time: 2026-12-29T18:27:24+08:00 (Asia/Shanghai)\n</turn_context>' +
              '\n\n<pasted-text path="/tmp/sessions/pasted-text/id/abcd1234/pasted-text.txt">\nThe user\'s pasted text:\nconst x = 1;\n</pasted-text>',
          },
          {
            type: 'text',
            text: '[image omitted from context: image/png, attached by user — already seen earlier in this conversation; re-read the file if you need it again]',
          },
        ],
      },
      rawSettled[1]!,
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '[image omitted from context: image/png, attached by user — already seen earlier in this conversation; re-read the file if you need it again]',
          },
          {
            type: 'text',
            text: '<turn_context>\nCurrent local time: 2026-12-29T18:28:00+08:00 (Asia/Shanghai)\n</turn_context>',
          },
        ],
      },
      rawSettled[3]!,
      { role: 'user', content: '第 3 轮追问' },
    ];

    expect(agyPriorHistoryFingerprint(turn3Hooked)).toBe(completedFp);
    const replay = formatAgyReplayHistory(turn3Hooked) ?? '';
    expect(replay).toContain(
      '[User]\n看这段粘贴 @/tmp/sessions/pasted-text/id/abcd1234/pasted-text.txt'
    );
    expect(replay).not.toContain('<pasted-text');
    expect(replay).not.toContain('image omitted from context');
  });

  it('does not swallow real user prose mentioning <turn_context> or containing inline tag examples', () => {
    const unclosedPrompt = '帮我修一下 <turn_context> 导致误判重建会话的 bug，这里没有闭合标签';
    const userPrompt = `${unclosedPrompt}\n\n<turn_context>\nexample\n</turn_context>\n\n后面还有真实说明不要吞掉。`;
    const rawSettled = [
      { role: 'user', content: userPrompt },
      { role: 'assistant', content: [{ type: 'text', text: '好的，我来修。' }] },
    ];
    const completedFp = agyCompletedHistoryFingerprint(rawSettled);

    const hookedNextTurn = [
      {
        role: 'user',
        content: `${userPrompt}\n\n<turn_context>\nCurrent local time: 2026-12-29T18:27:24+08:00 (Asia/Shanghai)\n</turn_context>`,
      },
      rawSettled[1]!,
      {
        role: 'user',
        content:
          '继续\n\n<turn_context>\nCurrent local time: 2026-12-29T18:30:00+08:00 (Asia/Shanghai)\n</turn_context>',
      },
    ];

    expect(agyPriorHistoryFingerprint(hookedNextTurn)).toBe(completedFp);
    const replay = formatAgyReplayHistory(hookedNextTurn) ?? '';
    expect(replay).toContain('帮我修一下 <turn_context> 导致误判重建会话的 bug');
    expect(replay).toContain('<turn_context>\nexample\n</turn_context>');
    expect(replay).toContain('后面还有真实说明不要吞掉。');
    expect(replay).not.toContain('Current local time:');

    // 仅含未闭合 <turn_context> 时同样不能把正文吞掉导致指纹失配
    const rawUnclosed = [
      { role: 'user', content: unclosedPrompt },
      { role: 'assistant', content: [{ type: 'text', text: '明白。' }] },
    ];
    const hookedUnclosed = [
      {
        role: 'user',
        content: `${unclosedPrompt}\n\n<turn_context>\nCurrent local time: 2026-12-29T18:27:24+08:00 (Asia/Shanghai)\n</turn_context>`,
      },
      rawUnclosed[1]!,
      { role: 'user', content: '继续' },
    ];
    expect(agyPriorHistoryFingerprint(hookedUnclosed)).toBe(
      agyCompletedHistoryFingerprint(rawUnclosed)
    );
    expect(formatAgyReplayHistory(hookedUnclosed)).toContain(unclosedPrompt);
  });

  it('keeps the completed fingerprint and uses a continuation request when context ends with tool results', () => {
    const completed = [
      { role: 'user', content: '第一轮' },
      { role: 'assistant', content: [{ type: 'text', text: '第一轮完成' }] },
    ];
    const completedFp = agyCompletedHistoryFingerprint(completed);
    const continuation = [
      ...completed,
      { role: 'user', content: '第二轮' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '' },
          { type: 'toolCall', id: 'call-1', name: 'read' },
        ],
      },
      { role: 'toolResult', toolName: 'read', content: [{ type: 'text', text: 'tool body' }] },
    ];

    expect(agyPriorHistoryFingerprint(continuation)).toBe(completedFp);

    const replay = formatAgyReplayHistory(continuation);
    expect(replay).toContain('[User]\n第一轮');
    expect(replay).toContain('[User]\n第二轮');
    expect(replay).toContain('[Tool result: read]\ntool body');

    const blocks = buildAgyPrompt({
      messages: continuation,
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'm',
      replayHistory: replay,
    });
    const text = blocks[0]?.type === 'text' ? blocks[0].text : '';
    expect(text).toContain('<conversation_history>');
    expect(text).toContain('Continue the same task from where it left off.');
    expect(text).not.toContain('<user_request>\n第二轮\n</user_request>');
  });
});
