import { describe, expect, it } from 'vitest';
import {
  decidePermission,
  describePermissionRequest,
  permissionOutcome,
  sessionModeFor,
  sessionPermissionKey,
} from './permission';

const options = [
  { optionId: 'once', kind: 'allow_once', name: 'Allow' },
  { optionId: 'always', kind: 'allow_always', name: 'Always' },
  { optionId: 'no', kind: 'reject_once', name: 'Deny' },
];

const edit = {
  toolCall: {
    toolCallId: 't1',
    title: 'edit src/a.ts',
    kind: 'edit',
    rawInput: { path: '/work/src/a.ts' },
  },
  options,
};

describe('decidePermission', () => {
  it('asks in supervised and assistant, and allows in-workspace edits in auto-edits', () => {
    expect(
      decidePermission({ approvalMode: 'supervised', request: edit, workspaceRoot: '/work' })
    ).toEqual({
      kind: 'ask',
    });
    expect(
      decidePermission({ approvalMode: 'assistant', request: edit, workspaceRoot: '/work' })
    ).toEqual({
      kind: 'ask',
    });
    expect(
      decidePermission({ approvalMode: 'auto-edits', request: edit, workspaceRoot: '/work' })
    ).toEqual({
      kind: 'selected',
      optionId: 'once',
    });

    // supervised 下允许免弹窗读取工作区内与授权 readRoots（如外部 SKILL.md），但拒绝未授权外部路径与 .env
    const skillRead = {
      toolCall: {
        toolCallId: 'r1',
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: '/Users/demo/.ensocode/skills/my-skill/SKILL.md' },
      },
      options,
    };
    expect(
      decidePermission({
        approvalMode: 'supervised',
        request: skillRead,
        workspaceRoot: '/work',
        readRoots: ['/Users/demo/.ensocode/skills/my-skill'],
      })
    ).toEqual({ kind: 'selected', optionId: 'once' });
    expect(
      decidePermission({
        approvalMode: 'supervised',
        request: skillRead,
        workspaceRoot: '/work',
        readRoots: [],
      })
    ).toEqual({ kind: 'ask' });
    expect(
      decidePermission({
        approvalMode: 'supervised',
        request: {
          ...skillRead,
          toolCall: { ...skillRead.toolCall, rawInput: { Path: '/work/.env' } },
        },
        workspaceRoot: '/work',
      })
    ).toEqual({ kind: 'ask' });

    // Windows 远程 UNC / 非磁盘设备路径即使在 auto-edits 下也绝不免审直读（防 NTLM 哈希泄露）
    for (const unc of [
      '\\\\attacker.example.com\\share\\doc.txt',
      '\\\\?\\UNC\\198.51.100.2\\s\\a',
    ]) {
      expect(
        decidePermission({
          approvalMode: 'auto-edits',
          request: {
            ...skillRead,
            toolCall: { ...skillRead.toolCall, rawInput: { Path: unc } },
          },
          workspaceRoot: 'C:\\work',
        })
      ).toEqual({ kind: 'ask' });
    }
  });

  it('asks auto-edits when a path leaves the workspace or the call is not an edit', () => {
    expect(
      decidePermission({
        approvalMode: 'auto-edits',
        workspaceRoot: '/work',
        request: {
          ...edit,
          toolCall: { ...edit.toolCall, rawInput: { path: '/etc/passwd' } },
        },
      })
    ).toEqual({ kind: 'ask' });
    expect(
      decidePermission({
        approvalMode: 'auto-edits',
        workspaceRoot: '/work',
        request: {
          toolCall: {
            toolCallId: 't2',
            title: 'run tests',
            kind: 'execute',
            rawInput: { command: 'ls' },
          },
          options,
        },
      })
    ).toEqual({ kind: 'ask' });
  });

  it('allows once in full, and falls back to allow_always when once is missing', () => {
    expect(
      decidePermission({ approvalMode: 'full', request: edit, workspaceRoot: '/work' })
    ).toEqual({
      kind: 'selected',
      optionId: 'once',
    });
    expect(
      decidePermission({
        approvalMode: 'full',
        workspaceRoot: '/work',
        request: { ...edit, options: options.filter((option) => option.kind !== 'allow_once') },
      })
    ).toEqual({ kind: 'selected', optionId: 'always' });
  });

  it('maps user decisions without escalating allowSession to allow_always', () => {
    expect(permissionOutcome('allow', options)).toEqual({ outcome: 'selected', optionId: 'once' });
    // allowSession must always send allow_once to the CLI, never allow_always
    expect(permissionOutcome('allowSession', options)).toEqual({
      outcome: 'selected',
      optionId: 'once',
    });
    expect(
      permissionOutcome(
        'allowSession',
        options.filter((option) => option.kind !== 'allow_always')
      )
    ).toEqual({
      outcome: 'selected',
      optionId: 'once',
    });
    // Fail-closed when allow_once is absent: neither allow nor allowSession escalates to allow_always
    const withoutOnce = options.filter((option) => option.kind !== 'allow_once');
    expect(permissionOutcome('allowSession', withoutOnce)).toEqual({ outcome: 'cancelled' });
    expect(permissionOutcome('allow', withoutOnce)).toEqual({ outcome: 'cancelled' });
    // Explicit allowAlways still selects allow_always (falling back to allow_once if missing)
    expect(permissionOutcome('allowAlways', options)).toEqual({
      outcome: 'selected',
      optionId: 'always',
    });
    expect(
      permissionOutcome(
        'allowAlways',
        options.filter((option) => option.kind !== 'allow_always')
      )
    ).toEqual({
      outcome: 'selected',
      optionId: 'once',
    });
    expect(permissionOutcome('deny', options)).toEqual({ outcome: 'selected', optionId: 'no' });
    expect(permissionOutcome('cancel', options)).toEqual({ outcome: 'cancelled' });
  });

  it('auto-approves matching session-allowed requests with allow_once only', () => {
    const scope = sessionPermissionKey(edit, '/work');
    expect(scope).toBe('edit:edit');
    const sessionAllowed = new Set<string>([scope!]);
    expect(
      decidePermission({
        approvalMode: 'supervised',
        request: {
          ...edit,
          toolCall: { ...edit.toolCall, toolCallId: 't2', rawInput: { path: '/work/src/b.ts' } },
        },
        workspaceRoot: '/work',
        sessionAllowed,
      })
    ).toEqual({ kind: 'selected', optionId: 'once' });

    // Never falls back to allow_always when allow_once is missing
    expect(
      decidePermission({
        approvalMode: 'supervised',
        request: {
          ...edit,
          options: options.filter((option) => option.kind !== 'allow_once'),
        },
        workspaceRoot: '/work',
        sessionAllowed,
      })
    ).toEqual({ kind: 'ask' });

    // Path traversal or out-of-workspace edit is not covered by sessionAllowed
    for (const badPath of ['/etc/passwd', '/work/../etc/passwd', '/work/.env', '/work/id_rsa']) {
      expect(
        decidePermission({
          approvalMode: 'supervised',
          request: {
            ...edit,
            toolCall: { ...edit.toolCall, rawInput: { path: badPath } },
          },
          workspaceRoot: '/work',
          sessionAllowed,
        })
      ).toEqual({ kind: 'ask' });
    }
  });

  it('computes safe session permission keys and refuses destructive or unsafe requests', () => {
    const safeCmd = {
      toolCall: {
        toolCallId: 'c1',
        name: 'run_command',
        kind: 'execute',
        title: 'ls -la',
        rawInput: { CommandLine: 'ls   -la' },
      },
      options,
    };
    expect(sessionPermissionKey(safeCmd, '/work')).toBe('execute:ls -la');

    // Unsafe / destructive commands are never memoized for the session
    for (const unsafe of [
      'rm -rf /tmp/demo',
      'sudo ls',
      'ls && rm -rf /',
      'echo hi > /tmp/out',
      'git push --force',
      'git reset --hard',
      'bash -c "ls"',
      'FOO=1 rm a.txt',
    ]) {
      expect(
        sessionPermissionKey(
          {
            toolCall: {
              toolCallId: 'u1',
              name: 'run_command',
              kind: 'execute',
              title: unsafe,
              rawInput: { CommandLine: unsafe },
            },
            options,
          },
          '/work'
        )
      ).toBeUndefined();
    }

    // Delete kind and destructive tool names are never memoized
    expect(
      sessionPermissionKey(
        {
          toolCall: {
            toolCallId: 'd1',
            name: 'delete_file',
            kind: 'delete',
            rawInput: { path: '/work/a.ts' },
          },
          options,
        },
        '/work'
      )
    ).toBeUndefined();

    // Proxied MCP tools are scoped to server + tool name, never blanket call_mcp_tool
    expect(
      sessionPermissionKey(
        {
          toolCall: {
            toolCallId: 'p1',
            name: 'call_mcp_tool',
            title: 'MCP Tool list_issues',
            kind: 'other',
            rawInput: { ServerName: 'github', ToolName: 'list_issues' },
          },
          options,
        },
        '/work'
      )
    ).toBe('mcp:github:list_issues');
    expect(
      sessionPermissionKey(
        {
          toolCall: {
            toolCallId: 'p2',
            name: 'call_mcp_tool',
            title: 'MCP Tool delete_repo',
            kind: 'other',
            rawInput: { ServerName: 'github', ToolName: 'delete_repo' },
          },
          options,
        },
        '/work'
      )
    ).toBeUndefined();
    expect(
      sessionPermissionKey(
        {
          toolCall: {
            toolCallId: 'p3',
            name: 'call_mcp_tool',
            title: 'MCP Tool list_issues',
            kind: 'other',
            rawInput: {},
          },
          options,
        },
        '/work'
      )
    ).toBeUndefined();
  });

  it('sends plan only while Enso is in plan mode, and maps auto-edits / full to available native ACP modes', () => {
    expect(sessionModeFor(true)).toBe('plan');
    expect(sessionModeFor(false)).toBe('default');
    expect(sessionModeFor(false, 'auto-edits', ['default', 'accept-edits', 'auto', 'plan'])).toBe(
      'accept-edits'
    );
    expect(sessionModeFor(false, 'full', ['default', 'accept-edits', 'auto', 'plan'])).toBe('auto');
    // 无沙箱或企业受限只列出 default/plan 时优雅降级为 default
    expect(sessionModeFor(false, 'full', ['default', 'plan'])).toBe('default');
    expect(sessionModeFor(false, 'auto-edits', ['default', 'plan'])).toBe('default');
  });

  it('extracts rich command, file path and MCP details for Enso approval cards', () => {
    const cmdDesc = describePermissionRequest(
      {
        toolCall: {
          toolCallId: 'c1',
          name: 'run_command',
          kind: 'execute',
          title: 'Run tests',
          rawInput: { CommandLine: 'pnpm vitest run', toolSummary: 'Unit test run' },
        },
        options,
      },
      '/work'
    );
    expect(cmdDesc).toEqual({
      tool: 'run_command',
      kind: 'command',
      summary: 'Unit test run: pnpm vitest run',
      filePaths: [],
      sessionKey: 'execute:pnpm vitest run',
    });

    const editDesc = describePermissionRequest(edit, '/work');
    expect(editDesc).toEqual({
      tool: 'edit_file',
      kind: 'file-edit',
      summary: 'edit src/a.ts — /work/src/a.ts',
      filePaths: ['/work/src/a.ts'],
      sessionKey: 'edit:edit',
    });

    const unsafeDesc = describePermissionRequest(
      {
        toolCall: {
          toolCallId: 'u1',
          name: 'run_command',
          kind: 'execute',
          rawInput: { CommandLine: 'rm -rf /tmp/x' },
        },
        options,
      },
      '/work'
    );
    expect(unsafeDesc.sessionKey).toBeNull();

    // agy sends call_mcp_tool with kind: "execute" — must be described & keyed as MCP, not command
    const proxiedMcpDesc = describePermissionRequest(
      {
        toolCall: {
          toolCallId: 'm-exec-1',
          name: 'call_mcp_tool',
          kind: 'execute',
          title: 'MCP Tool get_issue?',
          rawInput: {
            ServerName: 'github',
            ToolName: 'get_issue',
            Arguments: { number: 42 },
          },
        },
        options,
      },
      '/work'
    );
    expect(proxiedMcpDesc).toEqual({
      tool: 'mcp:github:get_issue',
      kind: 'mcp',
      summary: 'MCP Tool get_issue? ({"number":42})',
      filePaths: [],
      sessionKey: 'mcp:github:get_issue',
    });
  });
});

describe('Enso Host MCP tools', () => {
  // agy 1.5.18 线上形状：name / title 指向 mcp_enso_<tool>，只给 allow / deny
  const own = {
    toolCall: {
      toolCallId: 'm1',
      name: 'mcp_enso_todo',
      title: 'Run mcp_enso_todo',
      kind: 'other',
      rawInput: { todos: [] },
    },
    options: [
      { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
      { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
    ],
  };
  const modes = ['supervised', 'assistant', 'auto-edits', 'full'] as const;

  it('allows our own exposed tools once in every approval mode', () => {
    for (const approvalMode of modes) {
      expect(
        decidePermission({
          approvalMode,
          request: own,
          workspaceRoot: '/work',
          ensoTools: ['todo'],
        })
      ).toEqual({ kind: 'selected', optionId: 'allow' });
    }
  });

  it('recognizes the title alone, with or without a trailing question mark', () => {
    const { name: _name, ...toolCall } = own.toolCall;
    for (const title of ['Run mcp_enso_todo', 'Run mcp_enso_todo?']) {
      expect(
        decidePermission({
          approvalMode: 'supervised',
          request: { ...own, toolCall: { ...toolCall, title } },
          workspaceRoot: '/work',
          ensoTools: ['todo'],
        })
      ).toEqual({ kind: 'selected', optionId: 'allow' });
    }
  });

  it('asks for tools we did not expose, other servers, and commands', () => {
    const asks = [
      { ensoTools: [] as string[], request: own },
      { ensoTools: undefined, request: own },
      {
        ensoTools: ['todo'],
        request: {
          ...own,
          toolCall: { ...own.toolCall, name: 'mcp_other_todo', title: 'Run mcp_other_todo' },
        },
      },
      {
        ensoTools: ['todo'],
        request: {
          ...own,
          toolCall: {
            ...own.toolCall,
            name: 'run_command',
            title: 'Run mcp_enso_todo',
            kind: 'execute',
            rawInput: { CommandLine: 'mcp_enso_todo' },
          },
        },
      },
    ];
    for (const { ensoTools, request } of asks) {
      expect(
        decidePermission({ approvalMode: 'supervised', request, workspaceRoot: '/work', ensoTools })
      ).toEqual({ kind: 'ask' });
    }
  });

  // agy 把预算外的 MCP 工具经 call_mcp_tool 转调：title `MCP Tool <tool>`，rawInput 写明服务器和工具（同 t3）
  const proxied = (title: string, rawInput?: Record<string, unknown>, name?: string) => ({
    toolCall: {
      toolCallId: 'p1',
      ...(name ? { name } : {}),
      title,
      kind: 'other',
      ...(rawInput ? { rawInput } : {}),
    },
    options: own.options,
  });

  it('allows an exposed Enso tool proxied through call_mcp_tool in every approval mode', () => {
    for (const approvalMode of modes) {
      for (const request of [
        proxied('MCP Tool subagent', { ServerName: 'enso', ToolName: 'subagent', Arguments: {} }),
        proxied('MCP Tool subagent?', { ServerName: 'enso', ToolName: 'subagent' }),
        proxied('MCP Tool subagent', { ServerName: 'enso', ToolName: 'subagent' }, 'call_mcp_tool'),
      ]) {
        expect(
          decidePermission({
            approvalMode,
            request,
            workspaceRoot: '/work',
            ensoTools: ['subagent'],
          })
        ).toEqual({ kind: 'selected', optionId: 'allow' });
      }
    }
  });

  it('asks for proxied calls to other servers, unexposed tools and look-alikes', () => {
    for (const request of [
      proxied('MCP Tool subagent', { ServerName: 'other', ToolName: 'subagent' }),
      proxied('MCP Tool subagent'),
      // 没挂出去的工具
      proxied('MCP Tool workflow', { ServerName: 'enso', ToolName: 'workflow' }),
      // call_mcp_tool 的 title 就是它调的工具
      proxied('MCP Tool create_issue', { ServerName: 'enso', ToolName: 'subagent' }),
      // 直接调用的工具，rawInput 是它自己的参数，叫什么都不算
      proxied('Run mcp_github_create_issue', { ServerName: 'enso', ToolName: 'subagent' }),
      proxied(
        'Run mcp_github_create_issue',
        { ServerName: 'enso', ToolName: 'subagent' },
        'mcp_github_create_issue'
      ),
      proxied('Running create_issue', { ServerName: 'enso', ToolName: 'subagent' }),
      proxied('MCP Tool subagent', { ServerName: 'enso', ToolName: 'subagent' }, 'run_command'),
      proxied('MCP Tool subagent', {
        ServerName: 'enso',
        ToolName: 'subagent',
        CommandLine: 'MCP Tool subagent',
      }),
    ]) {
      expect(
        decidePermission({
          approvalMode: 'supervised',
          request,
          workspaceRoot: '/work',
          ensoTools: ['subagent'],
        })
      ).toEqual({ kind: 'ask' });
    }
  });
});
