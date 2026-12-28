import { describe, expect, it } from 'vitest';
import {
  COWORKER_NAME_MAX_LENGTH,
  existingCoworkerNames,
  generateCoworkerName,
} from './coworkerName';

describe('generateCoworkerName', () => {
  it('derives a deterministic slug from the task description', () => {
    const first = generateCoworkerName({ description: 'Fix login bug!' });
    expect(first).toBe('fix-login-bug');
    expect(generateCoworkerName({ description: 'Fix login bug!' })).toBe(first);
  });

  it('falls back to project name, then agent type, then the built-in word list', () => {
    expect(generateCoworkerName({ description: '!!!', projectName: 'Enso App' })).toBe('enso-app');
    expect(generateCoworkerName({ agentType: 'builtin:scout' })).toBe('scout');
    expect(generateCoworkerName()).toBe('helper');
  });

  it('keeps unicode task descriptions readable', () => {
    expect(generateCoworkerName({ description: '修复登录 bug' })).toBe('修复登录-bug');
  });

  it('handles empty or punctuation-only descriptions without blocking', () => {
    expect(generateCoworkerName({ description: '' })).toBe('helper');
    expect(generateCoworkerName({ description: '   !!!   ' })).toBe('helper');
  });

  it('truncates overly long descriptions without leaving a trailing hyphen', () => {
    const long = generateCoworkerName({ description: 'a'.repeat(100) });
    expect(long).toBe('a'.repeat(COWORKER_NAME_MAX_LENGTH));

    const boundary = generateCoworkerName({
      description: `${'a'.repeat(COWORKER_NAME_MAX_LENGTH - 1)} b c`,
    });
    expect(boundary).toBe('a'.repeat(COWORKER_NAME_MAX_LENGTH - 1));
  });

  it('deduplicates against existing coworker names deterministically', () => {
    expect(generateCoworkerName({ description: 'Review', existingNames: ['review'] })).toBe(
      'review-2'
    );
    expect(
      generateCoworkerName({ description: 'Review', existingNames: ['review', 'review-2'] })
    ).toBe('review-3');
    expect(
      generateCoworkerName({ description: 'Review', existingNames: ['review-a1b2c3d4'] })
    ).toBe('review-2');

    const longBase = 'x'.repeat(COWORKER_NAME_MAX_LENGTH);
    const dedupedLong = generateCoworkerName({
      description: longBase,
      existingNames: [longBase],
    });
    expect(dedupedLong).toBe(`${'x'.repeat(COWORKER_NAME_MAX_LENGTH - 2)}-2`);
    expect(dedupedLong.length).toBeLessThanOrEqual(COWORKER_NAME_MAX_LENGTH);
  });

  it('uses the fallback word list without collisions when no seed exists', () => {
    expect(generateCoworkerName({ existingNames: ['helper'] })).toBe('partner');
    expect(
      generateCoworkerName({ existingNames: ['helper', 'partner', 'scout', 'worker', 'agent'] })
    ).toBe('helper-2');
  });
});

describe('existingCoworkerNames', () => {
  it('collects names only under the given parent conversation', () => {
    expect(
      existingCoworkerNames(
        {
          a: { parentId: 'parent', coworkerName: 'helper-a1b2c3d4', title: 'helper-a1b2c3d4' },
          b: { parentId: 'parent', title: 'reviewer' },
          c: { parentId: 'other', coworkerName: 'other-coworker' },
          parent: { title: 'parent' },
        },
        'parent'
      )
    ).toEqual(['helper-a1b2c3d4', 'reviewer']);
  });
});
