import { describe, expect, it } from 'vitest';
import { applyConversationAuthorityProjection } from './projectAuthorityRemap';

describe('applyConversationAuthorityProjection', () => {
  it('moves remapped roots and their children onto the keeper project', () => {
    const conversations = {
      root: { projectId: 'dup', title: 'root' },
      child: { projectId: 'dup', parentId: 'root', title: 'child' },
      other: { projectId: 'keep', title: 'other' },
    };
    const next = applyConversationAuthorityProjection(conversations, [
      { conversationId: 'root', projectId: 'keep' },
    ]);
    expect(next).toEqual({
      root: { projectId: 'keep', title: 'root' },
      child: { projectId: 'keep', parentId: 'root', title: 'child' },
      other: { projectId: 'keep', title: 'other' },
    });
  });

  it('returns the same object when nothing remaps', () => {
    const conversations = { root: { projectId: 'keep' } };
    expect(
      applyConversationAuthorityProjection(conversations, [
        { conversationId: 'root', projectId: 'keep' },
      ])
    ).toBe(conversations);
  });

  it('mirrors memoryHidden both ways and leaves conversations outside the projection alone', () => {
    const conversations = {
      a: { projectId: 'p', title: 'a' },
      b: { projectId: 'p', title: 'b', memoryHidden: true },
      child: { projectId: 'p', parentId: 'a', memoryHidden: true },
    };
    const next = applyConversationAuthorityProjection(conversations, [
      { conversationId: 'a', projectId: 'p', memoryHidden: true },
      { conversationId: 'b', projectId: 'p' },
    ]);
    expect(next).toEqual({
      a: { projectId: 'p', title: 'a', memoryHidden: true },
      b: { projectId: 'p', title: 'b' },
      child: { projectId: 'p', parentId: 'a', memoryHidden: true },
    });
    expect(next.b).not.toHaveProperty('memoryHidden');
    expect(next.child).toBe(conversations.child);
  });

  it('mirrors memoryHidden and the project remap in the same pass', () => {
    const conversations = { root: { projectId: 'dup', title: 'root' } };
    expect(
      applyConversationAuthorityProjection(conversations, [
        { conversationId: 'root', projectId: 'keep', memoryHidden: true },
      ])
    ).toEqual({ root: { projectId: 'keep', title: 'root', memoryHidden: true } });
  });

  it('returns the same object when the hidden flag already matches', () => {
    const conversations = { a: { projectId: 'p', memoryHidden: true }, b: { projectId: 'p' } };
    expect(
      applyConversationAuthorityProjection(conversations, [
        { conversationId: 'a', projectId: 'p', memoryHidden: true },
        { conversationId: 'b', projectId: 'p' },
      ])
    ).toBe(conversations);
  });
});
