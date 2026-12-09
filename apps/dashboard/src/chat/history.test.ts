import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fromSummary,
  legacyConversations,
  migrateLegacy,
  titleFrom,
} from './history.js';

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
});

const legacy = (id: string, updatedAt: number) => ({
  id,
  title: id,
  model: 'm',
  messages: [{ role: 'user', content: `hello ${id}` }],
  updatedAt,
});

describe('playground history', () => {
  beforeEach(() => store.clear());

  it('reads conversations from the account summaries', () => {
    expect(
      fromSummary({
        id: 'a',
        title: 'A',
        model: 'm',
        createdAt: '2026-12-09T10:00:00.000Z',
        updatedAt: '2026-12-09T10:00:01.000Z',
      }),
    ).toEqual({
      id: 'a',
      title: 'A',
      model: 'm',
      updatedAt: Date.parse('2026-12-09T10:00:01.000Z'),
    });
  });

  it('reads browser history defensively', () => {
    store.set('vane-chat:u1', '{not json');
    expect(legacyConversations('u1')).toEqual([]);
    store.set(
      'vane-chat:u1',
      JSON.stringify([
        { id: 1 },
        null,
        { id: 'bad id!', messages: [{ role: 'user', content: 'x' }] },
        { id: 'empty', messages: [] },
        {
          id: 'ok',
          title: '',
          messages: [{ role: 'user', content: 'Hi\nmore' }],
        },
      ]),
    );
    expect(legacyConversations('u1')).toEqual([
      {
        id: 'ok',
        title: 'Hi',
        model: 'auto',
        updatedAt: 0,
        messages: [{ role: 'user', content: 'Hi\nmore' }],
      },
    ]);
    expect(legacyConversations('u2')).toEqual([]);
  });

  it('uploads browser history once, oldest first, skipping saved ones', async () => {
    store.set(
      'vane-chat:u1',
      JSON.stringify([legacy('new', 3), legacy('saved', 2), legacy('old', 1)]),
    );
    const saved: string[] = [];
    const count = await migrateLegacy('u1', new Set(['saved']), async (c) => {
      saved.push(c.id);
    });
    expect(count).toBe(2);
    expect(saved).toEqual(['old', 'new']);
    expect(store.has('vane-chat:u1')).toBe(false);
  });

  it('keeps browser history when an upload fails', async () => {
    store.set('vane-chat:u1', JSON.stringify([legacy('a', 1), legacy('b', 2)]));
    const count = await migrateLegacy('u1', new Set(), async (c) => {
      if (c.id === 'b') throw new Error('offline');
    });
    expect(count).toBe(1);
    expect(store.has('vane-chat:u1')).toBe(true);
  });

  it('titles a chat from its first line', () => {
    expect(titleFrom('  Hello there\nmore')).toBe('Hello there');
    expect(titleFrom('x'.repeat(60))).toHaveLength(48);
    expect(titleFrom('   ')).toBe('New chat');
  });
});
