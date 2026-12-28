import { describe, expect, it } from 'vitest';
import beta319Html from './__fixtures__/beta.319.atom.html?raw';
import beta319Markdown from './__fixtures__/beta.319.md?raw';
import beta323Html from './__fixtures__/beta.323.atom.html?raw';
import beta323Markdown from './__fixtures__/beta.323.md?raw';
import { parseGroupedReleaseNotes } from './notesParse';

const grouped = `内测版本（预发布）0.3.16-beta.12，由 main 上的 55e619c 自动构建，只推送给内测渠道用户。

## 新功能 (2)

- 条目（#1115）
- 条目（#1116）

## 修复 (1)

- 条目（#1117）

iOS：\`xxx.ipa\` 是**未签名**的 ipa（文件名里 ios- 之后是 iOS 版本号与构建号），不能直接安装，需自行重签（AltStore、Sideloadly 或自有证书）。`;

describe('parseGroupedReleaseNotes', () => {
  it('真实 beta.323 的 Atom HTML（App 实际收到的 releaseNotes）解析出分组、条目与 PR 引用，样板收进构建信息', () => {
    expect(parseGroupedReleaseNotes(beta323Html)).toEqual({
      intro: '',
      groups: [
        {
          name: '新功能',
          items: [
            {
              text: 'Git 历史：滚动到列表底部自动加载更多提交，并统一加载与空状态的显示',
              domain: 'Git',
              pr: {
                number: 1149,
                url: 'https://github.com/J3n5en/EnsoCode/pull/1149',
              },
            },
          ],
        },
      ],
      trailing: '',
      buildInfo: [
        '内测版本（预发布）0.3.16-beta.323，由 main 上的 5558882 自动构建，只推送给内测渠道用户。',
        'iOS：`EnsoCode-0.3.16-beta.323-ios-1.0.0-28-unsigned.ipa` 是**未签名**的 ipa（文件名里 ios- 之后是 iOS 版本号与构建号），不能直接安装，需自行重签（AltStore、Sideloadly 或自有证书）。',
      ],
    });
  });

  it('真实 beta.323 的 markdown release body 解析结果与 HTML 一致（PR 无 URL）', () => {
    expect(parseGroupedReleaseNotes(beta323Markdown)).toEqual({
      intro: '',
      groups: [
        {
          name: '新功能',
          items: [
            {
              text: 'Git 历史：滚动到列表底部自动加载更多提交，并统一加载与空状态的显示',
              domain: 'Git',
              pr: { number: 1149 },
            },
          ],
        },
      ],
      trailing: '',
      buildInfo: [
        '内测版本（预发布）0.3.16-beta.323，由 main 上的 5558882 自动构建，只推送给内测渠道用户。',
        'iOS：`EnsoCode-0.3.16-beta.323-ios-1.0.0-28-unsigned.ipa` 是**未签名**的 ipa（文件名里 ios- 之后是 iOS 版本号与构建号），不能直接安装，需自行重签（AltStore、Sideloadly 或自有证书）。',
      ],
    });
  });

  it('真实 beta.319（两组）的 Atom HTML 与 markdown 都能解析出组、条目、领域与 PR 号', () => {
    for (const [fixture, withUrl] of [
      [beta319Html, true],
      [beta319Markdown, false],
    ] as const) {
      expect(parseGroupedReleaseNotes(fixture)).toEqual({
        intro: '',
        groups: [
          {
            name: '新功能',
            items: [
              {
                text: '远程画面与 AI 电脑使用：允许操作 macOS 系统认证弹窗，继续保护密码管理器与凭据存储',
                domain: '远程画面',
                pr: {
                  number: 1151,
                  ...(withUrl ? { url: 'https://github.com/J3n5en/EnsoCode/pull/1151' } : {}),
                },
              },
              {
                text: 'Git 历史：提交行右键菜单支持复制完整 SHA',
                domain: 'Git',
                pr: {
                  number: 1146,
                  ...(withUrl ? { url: 'https://github.com/J3n5en/EnsoCode/pull/1146' } : {}),
                },
              },
            ],
          },
          {
            name: '维护',
            items: [
              {
                text: 'iOS：构建号升级到 28，同步 TestFlight 1.0.0 (28)',
                domain: 'iOS',
                pr: {
                  number: 1150,
                  ...(withUrl ? { url: 'https://github.com/J3n5en/EnsoCode/pull/1150' } : {}),
                },
              },
            ],
          },
        ],
        trailing: '',
        buildInfo: [
          '内测版本（预发布）0.3.16-beta.319，由 main 上的 dc427c3 自动构建，只推送给内测渠道用户。',
          'iOS：`EnsoCode-0.3.16-beta.319-ios-1.0.0-28-unsigned.ipa` 是**未签名**的 ipa（文件名里 ios- 之后是 iOS 版本号与构建号），不能直接安装，需自行重签（AltStore、Sideloadly 或自有证书）。',
        ],
      });
    }
  });

  it('组标题数量与实际条目数不一致时以实际条目数为准，多余空行不影响解析', () => {
    const loose =
      '\r\n\r\n## 新功能（5）\r\n\r\n- 甲（#1）\r\n\r\n\r\n* 乙（#2）\r\n\r\n## 修复（9）\r\n\r\n- 丙\r\n';
    expect(parseGroupedReleaseNotes(loose)).toEqual({
      intro: '',
      groups: [
        {
          name: '新功能',
          items: [
            { text: '甲', domain: '其他', pr: { number: 1 } },
            { text: '乙', domain: '其他', pr: { number: 2 } },
          ],
        },
        { name: '修复', items: [{ text: '丙', domain: '其他' }] },
      ],
      trailing: '',
      buildInfo: [],
    });
  });

  it('样板段落收进 buildInfo，非样板 intro / trailing 仍然保留', () => {
    const body = `这是一段正常引言。

## 新功能 (2)

- 条目（#1115）
- 条目（#1116）

## 修复 (1)

- 条目（#1117）

${grouped.split('\n\n').at(-1)}`;
    const parsed = parseGroupedReleaseNotes(body);
    expect(parsed?.intro).toBe('这是一段正常引言。');
    expect(parsed?.trailing).toBe('');
    expect(parsed?.buildInfo).toEqual([grouped.split('\n\n').at(-1)]);
  });

  it('PR 链接 title 里的 domain 优先于文字推导，非法 title 忽略', () => {
    const markdown = `## 修复 (1)

- 设置：修复部分场景下的选项保存失败（[#1150](https://github.com/J3n5en/EnsoCode/pull/1150 "插件")）

## 维护 (1)

- 设置：普通条目（[#1151](https://github.com/J3n5en/EnsoCode/pull/1151 "不存在的领域")）`;
    const parsed = parseGroupedReleaseNotes(markdown);
    expect(parsed?.groups[0].items[0]).toEqual({
      text: '设置：修复部分场景下的选项保存失败',
      domain: '插件',
      pr: { number: 1150, url: 'https://github.com/J3n5en/EnsoCode/pull/1150' },
    });
    expect(parsed?.groups[1].items[0]?.domain).toBe('设置');
  });

  it('没有 domain 信息的历史 release 用关键词兜底，识别不了归「其他」', () => {
    const parsed = parseGroupedReleaseNotes(
      '## 修复 (2)\n\n- 修复了某个小问题（#10）\n- 设置：修复选项记忆（#11）\n'
    );
    expect(parsed?.groups[0].items).toEqual([
      { text: '修复了某个小问题', domain: '其他', pr: { number: 10 } },
      { text: '设置：修复选项记忆', domain: '设置', pr: { number: 11 } },
    ]);
  });

  it('HTML 里的 PR 链接 title、强标签与行内代码能正确读出', () => {
    const html =
      '<h2>修复 (1)</h2>\n<ul>\n<li><strong>设置</strong>：修复 <code>foo</code> 选项（<a href="https://github.com/J3n5en/EnsoCode/pull/1149" title="界面">#1149</a>）</li>\n</ul>';
    expect(parseGroupedReleaseNotes(html)).toEqual({
      intro: '',
      groups: [
        {
          name: '修复',
          items: [
            {
              text: '设置：修复 foo 选项',
              domain: '界面',
              pr: { number: 1149, url: 'https://github.com/J3n5en/EnsoCode/pull/1149' },
            },
          ],
        },
      ],
      trailing: '',
      buildInfo: [],
    });
  });

  it('旧 beta、无组手写、h1、h3、组标题不带数量、空串和纯空白都返回 null', () => {
    expect(
      parseGroupedReleaseNotes('## 自 v0.3.15 以来的提交\n\n- fix: header drag\n- chore: notes\n')
    ).toBeNull();
    expect(parseGroupedReleaseNotes('手写说明。\n\n这次没有分组。')).toBeNull();
    expect(parseGroupedReleaseNotes('# 0.3.16\n\n## 新功能 (1)\n\n- 甲\n')).toBeNull();
    expect(parseGroupedReleaseNotes('## 新功能 (1)\n\n- 甲\n\n### 细节\n')).toBeNull();
    expect(parseGroupedReleaseNotes('#### 更深\n\n## 新功能 (1)\n\n- 甲\n')).toBeNull();
    expect(
      parseGroupedReleaseNotes('<h1>0.3.16</h1>\n<h2>新功能 (1)</h2>\n<ul><li>甲</li></ul>')
    ).toBeNull();
    expect(parseGroupedReleaseNotes('<h2>新功能</h2>\n<ul><li>甲</li></ul>')).toBeNull();
    expect(parseGroupedReleaseNotes('')).toBeNull();
    expect(parseGroupedReleaseNotes(' \n\t\n')).toBeNull();
  });
});
