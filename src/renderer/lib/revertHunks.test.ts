import { structuredPatch } from 'diff';
import { describe, expect, it } from 'vitest';
import { revertHunks } from './revertHunks';

function patchHunks(oldText: string, newText: string) {
  const patch = structuredPatch('a', 'b', oldText, newText, '', '', { context: 3 });
  return patch.hunks;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

interface Doc {
  lines: string[];
  eol: '\n' | '\r\n';
  finalNewline: boolean;
}

function render(doc: Doc): string {
  if (doc.lines.length === 0) return '';
  const joined = doc.lines.join(doc.eol);
  return doc.finalNewline ? joined + doc.eol : joined;
}

function randomDoc(rand: () => number): Doc {
  const count = Math.floor(rand() * 24);
  const lines = Array.from({ length: count }, () => {
    const length = Math.floor(rand() * 10);
    let text = '';
    for (let index = 0; index < length; index += 1) {
      text += String.fromCharCode(97 + Math.floor(rand() * 26));
    }
    return text;
  });
  return {
    lines,
    eol: rand() < 0.35 ? '\r\n' : '\n',
    finalNewline: count > 0 && rand() < 0.75,
  };
}

function mutate(doc: Doc, rand: () => number): Doc {
  const lines = doc.lines.slice();
  const kind = rand();
  if (lines.length === 0 || kind < 0.34) {
    const at = Math.floor(rand() * (lines.length + 1));
    lines.splice(at, 0, `i${Math.floor(rand() * 1000)}`);
  } else if (kind < 0.67) {
    lines.splice(Math.floor(rand() * lines.length), 1);
  } else {
    const at = Math.floor(rand() * lines.length);
    lines[at] = `${lines[at] ?? ''}Z`;
  }
  return {
    lines,
    eol: doc.eol,
    finalNewline: lines.length > 0 && (doc.finalNewline ? rand() > 0.15 : rand() < 0.15),
  };
}

describe('revertHunks', () => {
  it('行尾、文件结尾和首尾行的往返等于原文', () => {
    const samples = [
      ['a\nb\nc\n', 'a\nB\nc\n'],
      ['a\nb', 'a\nB'],
      ['', 'a\n'],
      ['a\n', ''],
      ['a', ''],
      ['a\nb\nc\n', 'A\nb\nc\n'],
      ['a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n'],
      ['a\r\nb', 'a\r\nB'],
      ['a\nb\nc\n', 'a\nb\n'],
      ['a\n', 'a\nb'],
      ['\n', 'x\n'],
      ['b\n', 'a\nb\n'],
      ['a\nb\nc\n', 'b\nc\n'],
      ['', ''],
    ] as const;
    for (const [oldText, newText] of samples) {
      expect(revertHunks(newText, patchHunks(oldText, newText))).toBe(oldText);
    }
  });

  it('随机编辑往返后等于原文', () => {
    for (const seed of [1, 2, 3, 7, 11, 19, 42, 99]) {
      const rand = mulberry32(seed);
      let doc = randomDoc(rand);
      const edits = 1 + Math.floor(rand() * 4);
      let next = doc;
      for (let index = 0; index < edits; index += 1) next = mutate(next, rand);
      const oldText = render(doc);
      const newText = render(next);
      expect(revertHunks(newText, patchHunks(oldText, newText))).toBe(oldText);
      doc = next;
    }
  });

  it('上下文对不上时返回 null', () => {
    const oldText = 'a\nb\nc\n';
    const newText = 'a\nB\nc\n';
    expect(revertHunks('a\nNO\nc\n', patchHunks(oldText, newText))).toBeNull();
    expect(revertHunks('a\nB\nc', patchHunks(oldText, newText))).toBeNull();
  });
});
