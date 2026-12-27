import { describe, expect, it } from 'vitest';
import { parseGroupedReleaseNotes } from './notesParse';

const grouped = `内测版本（预发布）0.3.16-beta.12，由 main 上的 55e619c 自动构建，只推送给内测渠道用户。

## 新功能 (2)

- 条目（#1115）
- 条目（#1116）

## 修复 (1)

- 条目（#1117）

iOS：\`xxx.ipa\` 是**未签名**的 ipa（文件名里 ios- 之后是 iOS 版本号与构建号），不能直接安装，需自行重签（AltStore、Sideloadly 或自有证书）。`;

describe('parseGroupedReleaseNotes', () => {
  it('多组正文解析出引言、分组和文末说明', () => {
    expect(parseGroupedReleaseNotes(grouped)).toEqual({
      intro:
        '内测版本（预发布）0.3.16-beta.12，由 main 上的 55e619c 自动构建，只推送给内测渠道用户。',
      groups: [
        { name: '新功能', items: ['条目（#1115）', '条目（#1116）'] },
        { name: '修复', items: ['条目（#1117）'] },
      ],
      trailing:
        'iOS：`xxx.ipa` 是**未签名**的 ipa（文件名里 ios- 之后是 iOS 版本号与构建号），不能直接安装，需自行重签（AltStore、Sideloadly 或自有证书）。',
    });
  });

  it('组顺序与契约示例不同也能解析', () => {
    const swapped = `## 修复 (1)

- 先修这个（#9）

## 新功能 (2)

- 甲（#1）
- 乙（#2）`;
    expect(parseGroupedReleaseNotes(swapped)).toEqual({
      intro: '',
      groups: [
        { name: '修复', items: ['先修这个（#9）'] },
        { name: '新功能', items: ['甲（#1）', '乙（#2）'] },
      ],
      trailing: '',
    });
  });

  it('空行、CRLF 和全角括号也能解析', () => {
    const loose =
      '\r\n\r\n## 新功能（2）\r\n\r\n- 甲\r\n\r\n* 乙\r\n\r\n\r\n## 修复（1）\r\n\r\n- 丙\r\n';
    expect(parseGroupedReleaseNotes(loose)).toEqual({
      intro: '',
      groups: [
        { name: '新功能', items: ['甲', '乙'] },
        { name: '修复', items: ['丙'] },
      ],
      trailing: '',
    });
  });

  it('条目没有（#N）尾缀时原样保留', () => {
    expect(parseGroupedReleaseNotes('## 修复 (1)\n\n- fix: header drag\n')).toEqual({
      intro: '',
      groups: [{ name: '修复', items: ['fix: header drag'] }],
      trailing: '',
    });
  });

  it('旧 beta、无组手写、h1、h3、数量不符、空串和纯空白都返回 null', () => {
    expect(
      parseGroupedReleaseNotes('## 自 v0.3.15 以来的提交\n\n- fix: header drag\n- chore: notes\n')
    ).toBeNull();
    expect(parseGroupedReleaseNotes('手写说明。\n\n这次没有分组。')).toBeNull();
    expect(parseGroupedReleaseNotes('# 0.3.16\n\n## 新功能 (1)\n\n- 甲\n')).toBeNull();
    expect(parseGroupedReleaseNotes('## 新功能 (1)\n\n- 甲\n\n### 细节\n')).toBeNull();
    expect(parseGroupedReleaseNotes('#### 更深\n\n## 新功能 (1)\n\n- 甲\n')).toBeNull();
    expect(parseGroupedReleaseNotes('## 新功能 (2)\n\n- 只有一条\n')).toBeNull();
    expect(parseGroupedReleaseNotes('')).toBeNull();
    expect(parseGroupedReleaseNotes(' \n\t\n')).toBeNull();
  });
});
