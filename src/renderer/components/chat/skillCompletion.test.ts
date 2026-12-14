import type { SlashCommand } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import {
  dedupeSlashCommands,
  extractSkillQuery,
  filterComposerCommands,
  type SlashCompletion,
  slashCompletionFrom,
} from './skillCompletion';

const slash = (query: string, scope: SlashCompletion['scope'] = 'all'): SlashCompletion => ({
  query,
  scope,
});

describe('extractSkillQuery', () => {
  it.each([
    ['$', ''],
    ['$review', 'review'],
    ['Please use $review', 'review'],
    ['Use\n$review', 'review'],
    ['Use\t$review', 'review'],
    ['Use\u00a0$review', 'review'],
    ['$hello-js_reverse', 'hello-js_reverse'],
    ['$代码审查', '代码审查'],
  ])('extracts the skill token in %j', (text, expected) => {
    expect(extractSkillQuery(text, text.length)).toBe(expected);
  });

  it.each(['plain text', '/review', '@review', 'foo$review', '\\$review', '$$review', '$review '])(
    'ignores non-trigger text %j',
    (text) => {
      expect(extractSkillQuery(text, text.length)).toBeNull();
    }
  );

  it('only reads up to the caret', () => {
    expect(extractSkillQuery('Use $review later', 7)).toBe('re');
  });
});

describe('filterComposerCommands', () => {
  const commands: SlashCommand[] = [
    { name: '/goal', description: 'Goal' },
    { name: '/review', description: 'Template' },
    { name: '/skill:review', description: 'Review skill' },
    { name: '/skill:hello-js_reverse', description: 'Reverse skill' },
  ];

  it('shows only skills for a bare dollar trigger, retaining canonical command names', () => {
    expect(filterComposerCommands(commands, null, '')).toEqual(commands.slice(2));
  });

  it('matches skill names case-insensitively without matching the protocol prefix', () => {
    expect(filterComposerCommands(commands, null, 'REV')).toEqual(commands.slice(2));
    expect(filterComposerCommands(commands, null, 'skill')).toEqual([]);
  });

  it('preserves slash command and template filtering', () => {
    expect(filterComposerCommands(commands, slash(''), null)).toEqual(commands);
    expect(filterComposerCommands(commands, slash('REVIEW'), null)).toEqual(commands.slice(1, 3));
  });

  it('returns nothing when neither trigger is active or no skill matches', () => {
    expect(filterComposerCommands(commands, null, null)).toEqual([]);
    expect(filterComposerCommands(commands, null, 'missing')).toEqual([]);
    expect(filterComposerCommands(commands, null, '100')).toEqual([]);
  });

  it('suggests every matching skill with no count cap', () => {
    const skills = Array.from({ length: 12 }, (_, i) => ({
      name: `/skill:test-${i}`,
      description: '',
    }));
    expect(filterComposerCommands([...commands.slice(0, 2), ...skills], null, '')).toEqual(skills);
  });

  it('keeps all of a few hundred candidates in registration order', () => {
    const skills = Array.from({ length: 300 }, (_, i) => ({
      name: `/skill:bulk-${String(i).padStart(3, '0')}`,
      description: `skill ${i}`,
    }));
    const picked = filterComposerCommands(skills, null, 'bulk');
    expect(picked).toHaveLength(300);
    expect(picked.map((command) => command.name)).toEqual(skills.map((command) => command.name));
  });

  it('returns nothing when no skill is registered at all', () => {
    expect(filterComposerCommands([], null, '')).toEqual([]);
  });

  it('keeps the first command when the same skill is registered more than once', () => {
    const ida = { name: '/skill:IDA-Skill', description: 'from settings' };
    const surge = { name: '/skill:Surge', description: 'from settings' };
    const merged = dedupeSlashCommands([
      ida,
      { name: '/skill:IDA-Skill', description: 'from project' },
      { name: '/skill:ida-skill', description: 'from session' },
      surge,
      { name: '/skill:Surge', description: 'from project' },
      { name: '/skill:android-reverse-engineering', description: 'android' },
    ]);
    expect(merged).toEqual([
      ida,
      surge,
      { name: '/skill:android-reverse-engineering', description: 'android' },
    ]);
  });

  it('does not let duplicate skills fill the suggestion window', () => {
    const ida = { name: '/skill:IDA-Skill', description: 'IDA' };
    const copies = Array.from({ length: 12 }, () => ida);
    expect(
      filterComposerCommands(
        [...copies, { name: '/skill:Surge', description: 'Surge' }],
        slash(''),
        null
      )
    ).toEqual([ida, { name: '/skill:Surge', description: 'Surge' }]);
    expect(filterComposerCommands(copies, slash('ida'), null)).toEqual([ida]);
  });
});

describe('slashCompletionFrom', () => {
  it.each([
    ['/review', true, slash('review', 'all')],
    ['/', true, slash('', 'all')],
    ['看下 /sk', true, slash('sk', 'skills')],
    ['/foo /ba', true, slash('ba', 'skills')],
    ['第一行\n/sk', true, slash('sk', 'skills')],
    ['/sk', false, slash('sk', 'skills')],
    [' \t/sk', true, slash('sk', 'skills')],
  ] as const)('reads a slash token from %j (at first node %s)', (before, atFirst, expected) => {
    expect(slashCompletionFrom(before, atFirst)).toEqual(expected);
  });

  it.each(['a/b', 'src/foo', 'https://x/y', 'plain', 'foo$bar', '看下 /sk 后面'])(
    'does not trigger on %j',
    (before) => {
      expect(slashCompletionFrom(before, true)).toBeNull();
    }
  );
});

describe('filterComposerCommands slash scope', () => {
  const commands: SlashCommand[] = [
    { name: '/goal', description: 'Goal' },
    { name: '/review', description: 'Template' },
    { name: '/skill:review', description: 'Review skill' },
    { name: '/skill:hello-js_reverse', description: 'Reverse skill' },
  ];

  it('keeps every command when the slash is at the start of the body', () => {
    expect(filterComposerCommands(commands, slash('', 'all'), null)).toEqual(commands);
    expect(filterComposerCommands(commands, slash('REVIEW', 'all'), null)).toEqual(
      commands.slice(1, 3)
    );
  });

  it('keeps only skills when the slash is not at the start, and still matches the full name', () => {
    expect(filterComposerCommands(commands, slash('', 'skills'), null)).toEqual(commands.slice(2));
    expect(filterComposerCommands(commands, slash('hello', 'skills'), null)).toEqual([commands[3]]);
    expect(filterComposerCommands(commands, slash('goal', 'skills'), null)).toEqual([]);
  });

  it('matches the skill name in the middle, and keeps full-name matching at the start', () => {
    const listed: SlashCommand[] = [
      { name: '/goal', description: 'Goal' },
      { name: '/skill:android-reverse-engineering', description: 'Android' },
      { name: '/skill:sketch', description: 'Sketch' },
    ];
    expect(filterComposerCommands(listed, slash('sk', 'skills'), null)).toEqual([listed[2]]);
    expect(filterComposerCommands(listed, slash('skill:ske', 'skills'), null)).toEqual([listed[2]]);
    expect(filterComposerCommands(listed, slash('sk', 'all'), null)).toEqual([
      listed[1],
      listed[2],
    ]);
  });
});
