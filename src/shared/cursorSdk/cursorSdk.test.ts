import { describe, expect, it } from 'vitest';
import { buildCursorSdkPrompt, countPriorAssistantTurns } from './promptBuilder';
import { buildCursorSdkToolSpecs, isExposedToCursorSdk } from './tools';

describe('cursorSdk promptBuilder', () => {
  it('wraps first turn with enso instructions and preserves user images', () => {
    const out = buildCursorSdkPrompt({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect README.md' },
            { type: 'image', data: 'YWJj', mimeType: 'image/png' },
          ],
        },
      ],
      planMode: false,
      includeInstructions: true,
      includePriorHistory: false,
      systemAppend: 'Always reply in Chinese.',
    });

    expect(out.text).toContain('<enso_instructions>');
    expect(out.text).toContain('Always reply in Chinese.');
    expect(out.text).toContain('<user_request>\nInspect README.md\n</user_request>');
    expect(out.text).not.toContain('<prior_conversation>');
    expect(out.images).toEqual([{ data: 'YWJj', mimeType: 'image/png' }]);
  });

  it('sends bare user text on resumed turns when instructions did not change', () => {
    const out = buildCursorSdkPrompt({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Turn 1' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Answer 1' }] },
        { role: 'user', content: [{ type: 'text', text: 'Turn 2 follow-up' }] },
      ],
      planMode: false,
      includeInstructions: false,
      includePriorHistory: false,
    });

    expect(out.text).toBe('Turn 2 follow-up');
    expect(out.images).toEqual([]);
  });

  it('includes prior conversation context when switching to a fresh SDK agent mid-session', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'Secret word is pineapple' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Got it, pineapple.' }] },
      { role: 'user', content: [{ type: 'text', text: 'What was the secret word?' }] },
    ];
    expect(countPriorAssistantTurns(messages)).toBe(1);

    const out = buildCursorSdkPrompt({
      messages,
      planMode: true,
      includeInstructions: true,
      includePriorHistory: true,
    });

    expect(out.text).toContain('## EnsoCode interaction mode: Plan');
    expect(out.text).toContain('<prior_conversation>');
    expect(out.text).toContain('Secret word is pineapple');
    expect(out.text).toContain('Got it, pineapple.');
    expect(out.text).toContain('<user_request>\nWhat was the secret word?\n</user_request>');
  });
});

describe('cursorSdk tools', () => {
  it('exposes EnsoCode workspace and host tools while excluding Pi-only RAM context tools', () => {
    expect(isExposedToCursorSdk('read')).toBe(true);
    expect(isExposedToCursorSdk('edit')).toBe(true);
    expect(isExposedToCursorSdk('bash')).toBe(true);
    expect(isExposedToCursorSdk('subagent')).toBe(true);
    expect(isExposedToCursorSdk('codemode')).toBe(false);
    expect(isExposedToCursorSdk('recall')).toBe(false);
    expect(isExposedToCursorSdk('turn_discard')).toBe(false);
    expect(isExposedToCursorSdk('explore_fold')).toBe(false);

    const specs = buildCursorSdkToolSpecs([
      {
        name: 'read',
        description: 'Read file',
        parameters: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
      {
        name: 'bash',
        description: 'Run command',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
      },
      {
        name: 'recall',
        description: 'Internal recall',
        parameters: { type: 'object' },
      },
    ]);

    expect(specs.map((s) => s.name)).toEqual(['read', 'bash']);
    expect(specs[0]?.annotations?.readOnlyHint).toBe(true);
    expect(specs[0]?.inputSchema).not.toHaveProperty('$schema');
    expect(specs[1]?.annotations?.readOnlyHint).toBeUndefined();
  });
});
