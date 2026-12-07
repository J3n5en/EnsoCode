import { describe, expect, it } from 'vitest';
import { parseCompactCommand } from './compactCommand';

describe('parseCompactCommand', () => {
  it('裸命令返回空对象（不带自定义指令）', () => {
    expect(parseCompactCommand('/compact')).toEqual({});
    expect(parseCompactCommand('  /compact  ')).toEqual({});
  });

  it('带参数时把其余正文当作摘要指令', () => {
    expect(parseCompactCommand('/compact 只保留接口契约')).toEqual({
      instructions: '只保留接口契约',
    });
    expect(parseCompactCommand('/compact  多行\n第二行 ')).toEqual({
      instructions: '多行\n第二行',
    });
  });

  it('大小写不敏感', () => {
    expect(parseCompactCommand('/Compact')).toEqual({});
  });

  it('中文输入法的全角斜杠与顿号同样识别', () => {
    // 全角标点模式下 / 打成全角 ／，有的键盘打成顿号 、
    expect(parseCompactCommand('／compact')).toEqual({});
    expect(parseCompactCommand('、compact')).toEqual({});
    expect(parseCompactCommand('／compact 只保留接口契约')).toEqual({
      instructions: '只保留接口契约',
    });
    expect(parseCompactCommand('、compact 只保留契约')).toEqual({
      instructions: '只保留契约',
    });
  });

  it('非 compact 命令返回 null', () => {
    expect(parseCompactCommand('/compaction')).toBeNull();
    expect(parseCompactCommand('/goal 修 bug')).toBeNull();
    expect(parseCompactCommand('compact')).toBeNull();
    expect(parseCompactCommand('帮我 /compact')).toBeNull();
  });

  it('正文里的顿号不被当成命令', () => {
    expect(parseCompactCommand('他、她')).toBeNull();
    expect(parseCompactCommand('、他、她')).toBeNull();
    expect(parseCompactCommand('、compact没空格但中文开头')).toBeNull();
  });
});
